/**
 * Moderation bulk-cancel: cancel every live engagement a suspended or
 * banned user is part of. Moderation is platform-initiated, so the buyer's
 * notice tiers never apply: a 1:1 booking, and a banned learner's class or
 * webinar seat, refunds every undelivered session in full and keeps the
 * earnings of the delivered ones, whoever was banned. A plan or class session
 * that has ended and waits for its verdict is left for that verdict.
 *
 * Mirrors the CAS doctrine of app/api/appointments/[appointmentId]/cancel:
 * status moves ride a guarded updateMany (double-cancel loses the CAS and is
 * skipped), refunds run AFTER each cancel commits because refundPayment owns
 * its own Serializable tx. Every step is idempotent, so a re-run after a
 * partial failure (or budget exhaustion) is safe.
 *
 * #1846 SM-B14 — each engagement's writes run under its appointment lock, the
 * atom the cancel, reschedule and withdraw routes take, so a ban cannot
 * interleave with a learner's cancel or an expert's accept. A held lock
 * fails that one engagement into `failures`, and a re-run picks it up.
 */
import { PAID_BY_MEMBER_WHERE } from "@/lib/payments/billing/paid-by-member";
import { settleCloseWithoutRefund } from "@/lib/payments/billing/removed-sessions";
import { stageNoticesForAppointmentHolds } from "@/lib/booking/backup-interest";
import { reportSeatSessionsUnknownFrom } from "@/lib/booking/seat-sessions-unknown";
import { STAFF_CANCEL_REFUND_REASON } from "@/lib/payments/operations/refund-cause";
import * as Sentry from "@sentry/nextjs";
import type { Prisma } from "@prisma/client";
import prisma, {
  ALLOCATION_TX_MAX_WAIT_MS,
  ALLOCATION_TX_TIMEOUT_MS,
  type Tx,
} from "@/lib/prisma";
import {
  liveParticipant,
  releaseParticipant,
} from "@/lib/booking/participants";
import { cancelExtraSession } from "@/lib/booking/extra-session-doors";
import { readExtraParent } from "@/lib/booking/extra-session-parent";
import {
  hasExtrasAhead,
  reasonWithExtras,
  syncExtraSeats,
} from "@/lib/booking/extra-session-seats";
import { deliveredUnjudgedWhere } from "@/lib/booking/class-series";
import { collaboratorUserIdsForEvent } from "@/lib/collaborators/recipients";
import { notifyAppointmentCancelled } from "@/lib/novu";
import { EMAIL_BUDGET_MS, sendAppointmentCancelledEmail } from "@/lib/email";
import { notificationScope } from "@/lib/novu/workflows";
import { appointmentItemHref, notificationHref } from "@/lib/novu/resolve-href";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { isRefusal } from "@/lib/errors/refusal";
import {
  driveRefundOwed,
  opsHeldMarkerMessage,
  recordRefundNeedsSupport,
  stampOwedOrHeld,
  type OwedRefundAlreadyHeld,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import { isModelledRefundRefusal } from "@/lib/payments/operations/refund";
import { quoteBookingRefund } from "@/lib/payments/operations/cancellation-policy";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import { isPriceFreePayment } from "@/lib/payments/funding-rail";
import { resolveBookingRefundContext } from "@/lib/booking/cancellation-scope";
import { lockBookingPayments } from "@/lib/booking/plan-advances";
import {
  coverWithGoodwill,
  owedWithoutGoodwillPaise,
} from "@/lib/payments/operations/goodwill-cost";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import { reportSentryError } from "@/lib/observability/report";
import {
  recordSystemErrorSafe,
  recordSystemEvent,
} from "@/lib/enterprise/system-events";
import {
  classSeriesLedgers,
  refundWholeEventPayments,
  releasedSeatOwedTx,
  stampWholeEventRefundsOwed,
  type EventSeatPlan,
} from "@/lib/payments/operations/event-refunds";
import { REFUNDABLE_BALANCE_SELECT } from "@/lib/payments/refundable-balance";
import {
  CANCELLABLE_FROM,
  EVENT_ALLOWED_FROM,
  SLOT_RESCHEDULABLE_FROM,
  transitionClassEvent,
  transitionConsultationRequest,
  transitionOccurrenceCompletion,
  transitionMentorshipRequest,
  transitionWebinarEvent,
} from "@/lib/booking/transitions";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { declineOpenReschedules } from "@/lib/booking/reschedule-decline";
import {
  withAppointmentLock,
  withEventCheckoutLock,
} from "@/utils/appointmentlock";
import { PERSONA_PROFILE_SELECT, personaProfileIds } from "@/lib/auth/personas";
import type { CancelImpact } from "@/schemas/backoffice/door-impact";

export interface BulkCancelSummary {
  engagementsCancelled: number;
  attendeeRemovals: number;
  refundsIssued: number;
  refundedPaise: number;
  failures: Array<{ kind: string; id: string; error: string }>;
  /**
   * Classes whose seats were refunded IN FULL because the per-seat pro-rata
   * series ledger could not be read — as opposed to the seats that were netted
   * to what the series did not deliver.
   *
   * Separate from `failures` on purpose. A `refundsIssued` / `refundedPaise`
   * total cannot express which of the two produced it: a class of ten sessions
   * with eight taught nets two, and the same class with an unreadable ledger
   * returns ten, and the two numbers are the same shape. An operator reading
   * only the totals cannot tell a correct pro-rata refund from a deliberate
   * over-refund, which is the whole reason this list exists.
   */
  refundedInFullOnUnreadableLedger: Array<{
    classId: string;
    reason: string;
  }>;
  /** Work items not reached inside the time budget — safe to re-run. */
  remaining: Array<{ kind: string; id: string }>;
  /** Payments that already owed another door's refund, so the ban added nothing; top up by hand. */
  refundsAlreadyOwed: OwedRefundAlreadyHeld[];
}

interface BulkCancelOptions {
  initiatedByUserId: string;
  notes?: string;
  /** Netlify functions are wall-clock capped; leave headroom for the rest
   *  of the best-effort phase. */
  budgetMs?: number;
}

type WorkItem =
  | { kind: "consultation" | "mentorship"; id: string }
  | { kind: "webinar-event" | "class-event"; id: string }
  | { kind: "webinar-attendance" | "class-attendance"; id: string }
  | { kind: "extra-session"; id: string; parentAppointmentId: string };

type FutureSlotFilter = {
  completionStatus: "SCHEDULED";
  startsAt: { gt: Date };
};

/** A seat is live while its event has a session that has not ended; one under way counts. */
const unendedSlot = (now: Date) =>
  ({
    completionStatus: "SCHEDULED",
    endsAt: { gt: now },
  }) satisfies Prisma.AppointmentOccurrenceWhereInput;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const captureModerationError = (error: unknown) =>
  Sentry.captureException(
    error instanceof Error ? error : new Error(String(error)),
    { tags: { subsystem: "moderation" } },
  );

/** Every live engagement a ban or suspension cancels: what the person booked, and what they host. */
async function collectWork(
  targetUserId: string,
): Promise<{ booked: WorkItem[]; hosted: WorkItem[] }> {
  const target = await prisma.user
    .findUnique({
      where: { id: targetUserId },
      select: PERSONA_PROFILE_SELECT,
      relationLoadStrategy: "join",
    })
    .then((row) => row && personaProfileIds(row));
  const futureSlot: FutureSlotFilter = {
    completionStatus: "SCHEDULED",
    startsAt: { gt: new Date() },
  };
  return {
    booked: target?.learnerProfileId
      ? await collectLearnerWork(
          target.learnerProfileId,
          targetUserId,
          futureSlot,
        )
      : [],
    hosted: target?.expertProfileId
      ? await collectExpertWork(target.expertProfileId, futureSlot)
      : [],
  };
}

/** What a ban or suspension would cancel now, counted from the rows the bulk cancel works on. */
export async function readCancelImpact(
  targetUserId: string,
): Promise<CancelImpact> {
  const { booked, hosted } = await collectWork(targetUserId);
  return { booked: booked.length, hosted: hosted.length };
}

export async function cancelFutureEngagementsForUser(
  targetUserId: string,
  { initiatedByUserId, notes, budgetMs = 15_000 }: BulkCancelOptions,
): Promise<BulkCancelSummary> {
  const deadline = Date.now() + budgetMs;
  const summary: BulkCancelSummary = {
    engagementsCancelled: 0,
    attendeeRemovals: 0,
    refundsIssued: 0,
    refundedPaise: 0,
    failures: [],
    refundedInFullOnUnreadableLedger: [],
    remaining: [],
    refundsAlreadyOwed: [],
  };

  const { booked, hosted } = await collectWork(targetUserId);
  const work = [...booked, ...hosted];

  const itemWriteFailures: unknown[] = [];
  for (let i = 0; i < work.length; i++) {
    if (Date.now() > deadline) {
      summary.remaining = work.slice(i);
      Sentry.captureMessage(
        `[moderation] bulk-cancel budget exhausted for user ${targetUserId}; ${summary.remaining.length} engagement(s) left — re-run the action to finish`,
        { tags: { subsystem: "moderation" } },
      );
      break;
    }
    await runWorkItem(work[i], targetUserId, {
      initiatedByUserId,
      notes,
      summary,
      itemWriteFailures,
    });
  }
  // The rooms follow the account's standing, whether or not a seat ended or a refund was due.
  const { revokeAccountSeatRooms } =
    await import("@/lib/stream/access-revocation");
  await revokeAccountSeatRooms(targetUserId, deadline);
  if (itemWriteFailures.length > 0) {
    captureModerationError(
      new AggregateError(
        itemWriteFailures,
        `[moderation] ${itemWriteFailures.length} operator item(s) for seats with no stored sessions could not be written for user ${targetUserId}`,
      ),
    );
  }

  return summary;
}

// Engagements where the target is the buyer (learner): exclusive
// consultations/subscriptions they own, plus group events they merely attend.
// A plan is collected while it is live, whether or not a session is placed ahead.
async function collectLearnerWork(
  learnerProfileId: string,
  targetUserId: string,
  futureSlot: FutureSlotFilter,
): Promise<WorkItem[]> {
  const [consultations, mentorships, attendedSlots, extras] = await Promise.all(
    [
      prisma.consultation.findMany({
        where: {
          requestedById: learnerProfileId,
          status: { in: [...CANCELLABLE_FROM] },
          appointment: { occurrences: { some: futureSlot } },
        },
        select: { id: true },
      }),
      prisma.mentorship.findMany({
        where: {
          requestedById: learnerProfileId,
          status: { in: [...CANCELLABLE_FROM] },
        },
        select: { id: true },
      }),
      prisma.appointmentOccurrence.findMany({
        where: {
          ...unendedSlot(futureSlot.startsAt.gt),
          appointment: {
            OR: [{ webinarId: { not: null } }, { classId: { not: null } }],
            participants: {
              some: { ...liveParticipant(targetUserId), role: "LEARNER" },
            },
          },
        },
        select: {
          appointment: { select: { webinarId: true, classId: true } },
        },
      }),
      collectExtras(futureSlot, endedPlan({ requestedById: learnerProfileId })),
    ],
  );

  const work: WorkItem[] = [
    ...consultations.map((c) => ({ kind: "consultation" as const, id: c.id })),
    ...mentorships.map((s) => ({ kind: "mentorship" as const, id: s.id })),
    ...extras,
  ];
  const webinarIds = new Set<string>();
  const classIds = new Set<string>();
  for (const slot of attendedSlots) {
    if (slot.appointment?.webinarId) webinarIds.add(slot.appointment.webinarId);
    if (slot.appointment?.classId) classIds.add(slot.appointment.classId);
  }
  work.push(
    ...Array.from(webinarIds, (id) => ({
      kind: "webinar-attendance" as const,
      id,
    })),
    ...Array.from(classIds, (id) => ({
      kind: "class-attendance" as const,
      id,
    })),
  );
  return work;
}

// Engagements the target hosts (expert): exclusive engagements plus whole
// group events they run — every attendee is refunded when these cancel.
// A plan is collected while it is live, whether or not a session is placed ahead.
async function collectExpertWork(
  expertProfileId: string,
  futureSlot: FutureSlotFilter,
): Promise<WorkItem[]> {
  const [consultations, mentorships, webinars, classes, extras] =
    await Promise.all([
      prisma.consultation.findMany({
        where: {
          consultationPlan: { expertProfileId },
          status: { in: [...CANCELLABLE_FROM] },
          appointment: { occurrences: { some: futureSlot } },
        },
        select: { id: true },
      }),
      prisma.mentorship.findMany({
        where: {
          mentorshipPlan: { expertProfileId },
          status: { in: [...CANCELLABLE_FROM] },
        },
        select: { id: true },
      }),
      prisma.webinar.findMany({
        where: {
          webinarPlan: { expertProfileId },
          status: { in: EVENT_ALLOWED_FROM.CANCELLED },
          appointment: { occurrences: { some: futureSlot } },
        },
        select: { id: true },
      }),
      prisma.class.findMany({
        where: {
          classPlan: { expertProfileId },
          status: { in: EVENT_ALLOWED_FROM.CANCELLED },
          appointment: { occurrences: { some: futureSlot } },
        },
        select: { id: true },
      }),
      // Extras of a class whose sold sessions are over; one still running takes its extras with it above.
      collectExtras(futureSlot, {
        OR: [
          {
            class: { classPlan: { expertProfileId } },
            NOT: {
              class: { status: { in: EVENT_ALLOWED_FROM.CANCELLED } },
              occurrences: { some: futureSlot },
            },
          },
          endedPlan({ mentorshipPlan: { expertProfileId } }),
        ],
      }),
    ]);
  return [
    ...consultations.map((c) => ({ kind: "consultation" as const, id: c.id })),
    ...mentorships.map((s) => ({ kind: "mentorship" as const, id: s.id })),
    ...webinars.map((w) => ({ kind: "webinar-event" as const, id: w.id })),
    ...classes.map((c) => ({ kind: "class-event" as const, id: c.id })),
    ...extras,
  ];
}

/** A plan that is over; cancelling a live one takes its extras with it. */
const endedPlan = (plan: Prisma.MentorshipWhereInput) =>
  ({
    mentorship: { ...plan, status: { notIn: [...CANCELLABLE_FROM] } },
  }) satisfies Prisma.AppointmentWhereInput;

/** The extra sessions still ahead of the sold bookings that match. */
async function collectExtras(
  futureSlot: FutureSlotFilter,
  extraOf: Prisma.AppointmentWhereInput,
): Promise<WorkItem[]> {
  const extras = await prisma.appointment.findMany({
    where: {
      occurrences: { some: { ...futureSlot, deletedAt: null } },
      extraOf,
    },
    select: { id: true, extraOfAppointmentId: true },
  });
  return extras.flatMap(({ id, extraOfAppointmentId: parentAppointmentId }) =>
    parentAppointmentId
      ? [{ kind: "extra-session" as const, id, parentAppointmentId }]
      : [],
  );
}

// Dispatch a single work item; every failure is recorded and swallowed so the
// budgeted loop continues to the next engagement.
async function runWorkItem(
  item: WorkItem,
  targetUserId: string,
  ctx: {
    initiatedByUserId: string;
    notes?: string;
    summary: BulkCancelSummary;
    itemWriteFailures: unknown[];
  },
): Promise<void> {
  const { initiatedByUserId, notes, summary } = ctx;
  try {
    switch (item.kind) {
      case "consultation":
      case "mentorship":
        await cancelExclusiveEngagement(item.kind, item.id, {
          targetUserId,
          initiatedByUserId,
          notes,
          summary,
        });
        break;
      case "webinar-event":
      case "class-event":
        await cancelGroupEvent(item.kind, item.id, {
          initiatedByUserId,
          summary,
        });
        break;
      case "webinar-attendance":
      case "class-attendance":
        await removeAttendee(item.kind, item.id, targetUserId, {
          initiatedByUserId,
          summary,
        });
        break;
      case "extra-session": {
        const parent = await readExtraParent(item.parentAppointmentId);
        if (!parent) break;
        await cancelExtraSession({
          parent,
          extraId: item.id,
          actorUserId: initiatedByUserId,
          byStaff: true,
        });
        summary.engagementsCancelled += 1;
        break;
      }
    }
  } catch (error) {
    summary.failures.push({
      kind: item.kind,
      id: item.id,
      error:
        (isRefusal(error)
          ? opsHeldMarkerMessage(error, "re-run the ban's bulk cancel")
          : null) ?? errMsg(error),
    });
    // A held refund marker refused the cancel with nothing committed; a re-run retries it.
    if (isRefusal(error)) await recordRefundNeedsSupport(error);
    else captureModerationError(error);
    // A failed operator-item write is collected and reported once; the bulk cancel moves on.
    await reportSeatSessionsUnknownFrom(error).catch((itemError: unknown) =>
      ctx.itemWriteFailures.push(itemError),
    );
  }
}

interface NormalizedEngagement {
  planTitle?: string;
  expertUser?: { id: string; name: string | null } | null;
  learnerUser?: { id: string; name: string | null } | null;
  appointments: Array<{
    id: string;
    appointmentType: string;
    organizationId: string | null;
  }>;
}

async function loadExclusiveEngagement(
  kind: "consultation" | "mentorship",
  engagementId: string,
): Promise<NormalizedEngagement | null> {
  const planSelect = {
    select: {
      title: true,
      expertProfile: {
        select: { user: { select: { id: true, name: true } } },
      },
    },
  } as const;
  const requestedBySelect = {
    select: { user: { select: { id: true, name: true } } },
  } as const;
  const appointmentSelect = {
    select: {
      id: true,
      appointmentType: true,
      // ADR 23 — attribute the cancellation notification to the dashboard that
      // owns the session rather than defaulting everyone to their personal one.
      organizationId: true,
    },
  } as const;

  if (kind === "consultation") {
    // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
    const row = await prisma.consultation.findUnique({
      where: { id: engagementId },
      select: {
        consultationPlan: planSelect,
        requestedBy: requestedBySelect,
        appointment: appointmentSelect,
      },
    });
    if (!row) return null;
    return {
      planTitle: row.consultationPlan?.title,
      expertUser: row.consultationPlan?.expertProfile?.user,
      learnerUser: row.requestedBy?.user,
      appointments: row.appointment ? [row.appointment] : [],
    };
  }

  // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
  const row = await prisma.mentorship.findUnique({
    where: { id: engagementId },
    select: {
      mentorshipPlan: planSelect,
      requestedBy: requestedBySelect,
      appointment: appointmentSelect,
    },
  });
  if (!row) return null;
  return {
    planTitle: row.mentorshipPlan?.title,
    expertUser: row.mentorshipPlan?.expertProfile?.user,
    learnerUser: row.requestedBy?.user,
    appointments: row.appointment ? [row.appointment] : [],
  };
}

/**
 * What a ban owes on a 1:1 booking, read on the cancel's transaction before it
 * releases the sessions: the expert-side cancel quote, so every undelivered
 * session refunds in full and a delivered one keeps its earnings.
 */
async function quoteModerationRefund(
  tx: Tx,
  kind: "consultation" | "mentorship",
  engagementId: string,
  appointmentId: string,
) {
  if (kind === "mentorship") await lockBookingPayments(tx, appointmentId);
  const bookingCtx = await resolveBookingRefundContext(
    kind === "consultation"
      ? { appointmentId, consultationId: engagementId }
      : { appointmentId, mentorshipId: engagementId },
    undefined,
    tx,
  );
  const paid = bookingCtx.paidPayment;
  if (!paid)
    return {
      bookingCtx,
      owed: null,
      creditReturnNeedsReview: false,
      covers: null,
    };
  const quoteInput = {
    policy: bookingCtx.policy,
    hoursUntilNextSession: bookingCtx.hoursUntilNextSession,
    slotsTotal: bookingCtx.slotsTotal,
    sessionsRemaining: bookingCtx.sessionsRemaining,
    sessionsTotal: bookingCtx.sessionsTotal,
    sessionsRefunded: bookingCtx.sessionsRefunded,
    sessionsCompleted: bookingCtx.sessionsCompleted,
    scheduledStarts: bookingCtx.scheduledStarts,
    nowMs: bookingCtx.quotedAtMs,
    alreadyRefundedPaise: bookingCtx.alreadyRefundedPaise,
    payers: bookingCtx.payers,
    outageVoids: bookingCtx.outageVoids,
    expertAbsentVoids: bookingCtx.expertAbsentVoids,
    isMentorship: kind === "mentorship",
    isExpertInitiated: true,
    isFreeCreditFunded:
      paid.amountPaise === 0 && paid.paymentIntent.startsWith("free_"),
    grossPaise: paid.amountPaise,
    refundablePaise: paid.refundablePaise,
  };
  const quote = quoteBookingRefund(quoteInput);
  // A credit plan with delivered sessions restores whole or not at all, so its
  // undelivered share goes to a human unless no credit is still consumed.
  const creditReturnNeedsReview =
    quote.creditReturnNeedsReview &&
    (await creditStillUsedPaise(tx, paid.id)) > 0;
  let owed: RefundOwedMarker | null = null;
  if (!isPriceFreePayment(paid)) {
    if (quote.creditRestoresInFull) {
      owed = moderationRefundOwed(appointmentId, paid.id, null);
    } else if (quote.refundPaise > 0) {
      owed = moderationRefundOwed(appointmentId, paid.id, quote.refundPaise);
    }
  }
  const covers = {
    paymentId: paid.id,
    owedPaise: owedWithoutGoodwillPaise(quoteInput, {
      goodwillPaise: paid.goodwillPaise,
      removedShortPaise: bookingCtx.removedShortPaise,
    }),
    sendsPaise: quote.refundPaise,
    goodwillPaise: paid.goodwillPaise,
    key: `moderation:${appointmentId}`,
    reason: MODERATION_REASON,
  };
  return { bookingCtx, owed, creditReturnNeedsReview, covers };
}

/** What the cancel commit stamped, and what its caller settles after it. */
type ExclusiveCancel = {
  owed: RefundOwedMarker | null;
  held: OwedRefundAlreadyHeld | null;
  /** The plan payment whose kept tranches start their hold once the refund settles. */
  planPaymentId: string | null;
  cancelledAt: Date;
};

/**
 * Guarded status move plus the slot soft-cancel that rides with it. Returns
 * null when there was nothing to cancel: the CAS found the engagement already
 * terminal, or every session was held and none is owed.
 */
async function casCancelExclusiveEngagement(
  kind: "consultation" | "mentorship",
  engagementId: string,
  appointmentId: string | null,
  ctx: { initiatedByUserId: string; notes?: string; expertStays: boolean },
): Promise<ExclusiveCancel | null> {
  const now = new Date();
  const cancellationData = {
    cancellationReason: "MODERATION" as const,
    cancellationNotes: ctx.notes ?? null,
    cancelledAt: now,
    cancelledById: ctx.initiatedByUserId,
  };
  const audit = {
    actorUserId: ctx.initiatedByUserId,
    reason: MODERATION_REASON,
  };

  const cancel = () =>
    prisma.$transaction(async (tx) => {
      const refund = appointmentId
        ? await quoteModerationRefund(tx, kind, engagementId, appointmentId)
        : null;
      // Sessions all held and none owed: the outcome sweep and the plan end settle it.
      if (refund?.bookingCtx.windowState === "DELIVERED") return null;
      const paymentId = refund?.bookingCtx.paidPayment?.id ?? null;
      try {
        if (kind === "consultation") {
          await transitionConsultationRequest(tx, {
            ...audit,
            where: { id: engagementId },
            to: "CANCELLED",
            fromIn: [...CANCELLABLE_FROM],
            data: cancellationData,
          });
        } else {
          await transitionMentorshipRequest(tx, {
            ...audit,
            // Pinned to the removed-session count the quote read, so a support
            // refund committing meanwhile is never paid a second time.
            where: {
              id: engagementId,
              ...(refund
                ? { sessionsRefunded: refund.bookingCtx.sessionsRefunded }
                : {}),
            },
            to: "CANCELLED",
            fromIn: [...CANCELLABLE_FROM],
            data: cancellationData,
          });
        }
      } catch (err) {
        if (!(err instanceof IllegalTransitionError)) throw err;
        if (kind === "mentorship" && refund) {
          const plan = await tx.mentorship.findUnique({
            where: { id: engagementId },
            select: { status: true, sessionsRefunded: true },
          });
          if (
            plan &&
            CANCELLABLE_FROM.includes(plan.status) &&
            plan.sessionsRefunded !== refund.bookingCtx.sessionsRefunded
          ) {
            throw new Error(
              `A refund changed plan ${engagementId} while the ban was cancelling it; re-run the action`,
            );
          }
        }
        return null;
      }
      if (kind === "mentorship" && refund?.covers)
        await coverWithGoodwill(tx, refund.covers);
      // The refund the ban owes commits with the cancel; one another door
      // already owes is reported instead (first writer wins).
      const held = refund?.owed ? await stampOwedOrHeld(tx, refund.owed) : null;
      if (refund?.creditReturnNeedsReview && paymentId) {
        await recordSystemEvent({
          db: tx,
          strict: true,
          category: "BOOKING",
          severity: "WARN",
          message: `Credit seat ${paymentId} needs a partial credit return`,
          context: {
            paymentId,
            appointmentId,
            sessionsTotal: refund.bookingCtx.sessionsTotal,
            sessionsCompleted: refund.bookingCtx.sessionsCompleted,
          },
          correlationId: `partial-credit:${paymentId}`,
        });
      }
      // With no refund to cascade, the plan's kept tranches start their hold in
      // this commit; a credit return awaiting review keeps them unheld.
      if (
        kind === "mentorship" &&
        paymentId &&
        !refund?.owed &&
        !refund?.creditReturnNeedsReview
      ) {
        await stampTranchesOnCancel(tx, { paymentId, now });
      }
      // A banned expert's time is nobody's to book.
      if (appointmentId && ctx.expertStays) {
        await stageNoticesForAppointmentHolds(tx, appointmentId, {
          includeConfirmed: true,
        });
      }
      await releaseEngagementOccurrences(
        tx,
        kind === "consultation"
          ? { appointment: { consultationId: engagementId } }
          : {
              appointment: { mentorshipId: engagementId },
              // Priced as held: a plan's ended session stays and waits for its verdict.
              id: { notIn: refund?.bookingCtx.awaitingVerdictIds ?? [] },
            },
        now,
        audit,
      );
      if (kind === "mentorship" && appointmentId && !refund?.owed) {
        await settleCloseWithoutRefund(tx, appointmentId);
      }
      // #1846 SM-B14 — an open proposal on a cancelled booking would keep its
      // reservation and let the expiry sweep act on a dead booking.
      if (appointmentId) {
        await declineOpenReschedules(tx, appointmentId, audit);
      }
      return {
        owed: held ? null : (refund?.owed ?? null),
        held,
        planPaymentId: kind === "mentorship" ? paymentId : null,
        cancelledAt: now,
      };
    }, BAN_TX_OPTIONS);
  // A request that never got a wrapper has no atom to lock; its CAS decides.
  return appointmentId ? withAppointmentLock(appointmentId, cancel) : cancel();
}

const MODERATION_REASON = "moderation";
/** A ban's writes scale with a plan's sessions or an event's seats, so each transaction gets the allocation limits. */
const BAN_TX_OPTIONS = {
  maxWait: ALLOCATION_TX_MAX_WAIT_MS,
  timeout: ALLOCATION_TX_TIMEOUT_MS,
};
const GROUP_EVENT_REFUND_REASON = STAFF_CANCEL_REFUND_REASON.MODERATION;

/**
 * Tombstone the engagement's live slots. Since #1694 the overlap constraint
 * exempts only `deletedAt IS NOT NULL`, so a CANCELLED row without the
 * tombstone stayed armed and phantom-blocked the expert's time.
 */
async function releaseEngagementOccurrences(
  tx: Pick<Tx, "appointmentOccurrence" | "bookingStatusHistory">,
  scope: Prisma.AppointmentOccurrenceWhereInput,
  now: Date,
  audit: { actorUserId: string; reason: string },
): Promise<void> {
  await transitionOccurrenceCompletion(tx, {
    ...audit,
    where: { ...scope, deletedAt: null },
    to: "CANCELLED",
    fromIn: [...SLOT_RESCHEDULABLE_FROM],
    data: { deletedAt: now },
    allowZero: true,
  });
  // Rows the pre-#1583 raw release already left CANCELLED are still armed
  // without a tombstone; no status moves here, so no helper is involved.
  await tx.appointmentOccurrence.updateMany({
    where: { ...scope, completionStatus: "CANCELLED", deletedAt: null },
    data: { deletedAt: now },
  });
}

/** A ban's owed refund under the door's own key; a null amount is a whole credit restoration. */
function moderationRefundOwed(
  appointmentId: string,
  paymentId: string,
  amountPaise: number | null,
): RefundOwedMarker {
  return {
    paymentId,
    amountPaise,
    key: `moderation:${appointmentId}:${paymentId}`,
    reason: STAFF_CANCEL_REFUND_REASON.MODERATION,
  };
}

async function notifyExclusiveCancellation(
  kind: "consultation" | "mentorship",
  engagement: NormalizedEngagement,
  hadExtras: boolean,
): Promise<void> {
  const userIds = [
    engagement.expertUser?.id,
    engagement.learnerUser?.id,
  ].filter((id): id is string => !!id);
  if (userIds.length === 0) return;

  const engagementOrgId = engagement.appointments[0]?.organizationId ?? null;
  const appointmentType =
    engagement.appointments[0]?.appointmentType ??
    (kind === "mentorship" ? "MENTORSHIP" : "CONSULTATION");
  await notifyAppointmentCancelled(
    userIds,
    {
      ...notificationScope(engagementOrgId),
      appointmentId: engagement.appointments[0]?.id,
      appointmentType,
      expertName: engagement.expertUser?.name || "Expert",
      learnerName: engagement.learnerUser?.name || "Learner",
      // #536 — never show the customer a placeholder as the session's name.
      planTitle: planTitleOrSessionLabel(engagement.planTitle, appointmentType),
      dashboardUrl: notificationHref(engagementOrgId, "appointments"),
      reason: reasonWithExtras("MODERATION", hadExtras),
      cancelledBy: "system",
    },
    { required: { kind: "CANCELLED_BY_STAFF", recipients: userIds } },
  );
  // #1653 — the email twin; the sender never throws.
  const engagementAppointmentId = engagement.appointments[0]?.id;
  if (engagementAppointmentId) {
    await sendAppointmentCancelledEmail(
      {
        appointmentId: engagementAppointmentId,
        userIds,
        // Required only for the learner; the expert's copy follows their switch, unlike the bell.
        attendeeUserIds: [engagement.learnerUser?.id],
        onCalendar: true,
        cancelledBy: "Familiarise",
        reason: reasonWithExtras("Account moderation", hadExtras),
        dashboardUrl: appointmentItemHref(engagementAppointmentId),
      },
      EMAIL_BUDGET_MS.JOB,
    );
  }
}

async function cancelExclusiveEngagement(
  kind: "consultation" | "mentorship",
  engagementId: string,
  ctx: {
    targetUserId: string;
    initiatedByUserId: string;
    notes?: string;
    summary: BulkCancelSummary;
  },
) {
  const engagement = await loadExclusiveEngagement(kind, engagementId);
  if (!engagement) return;
  const appointmentId = engagement.appointments[0]?.id ?? null;
  const hadExtras =
    kind === "mentorship" &&
    !!appointmentId &&
    (await hasExtrasAhead(prisma, appointmentId));

  const cancelled = await casCancelExclusiveEngagement(
    kind,
    engagementId,
    appointmentId,
    { ...ctx, expertStays: engagement.expertUser?.id !== ctx.targetUserId },
  );
  if (!cancelled) return; // nothing to cancel, so no refund

  ctx.summary.engagementsCancelled += 1;
  if (cancelled.held) ctx.summary.refundsAlreadyOwed.push(cancelled.held);

  if (cancelled.owed) {
    const settled = await issueOwedRefund(
      cancelled.owed,
      ctx.initiatedByUserId,
      ctx.summary,
    );
    // The plan's kept tranches start their hold once the refund has settled,
    // never under a pending or failed one.
    if (settled && cancelled.planPaymentId) {
      await stampKeptTranches(
        cancelled.planPaymentId,
        cancelled.cancelledAt,
        ctx.summary,
      );
    }
  }

  await notifyExclusiveCancellation(kind, engagement, hadExtras);
}

/**
 * The event's guarded status move plus the slot release, under the event
 * wrapper's appointment lock (#1846 SM-B14). Returns the seat plans the commit
 * stamped, or null when the CAS found nothing to move — the event was already
 * terminal.
 */
async function casCancelGroupEvent(
  isWebinar: boolean,
  eventId: string,
  initiatedByUserId: string,
  ledgers: Awaited<ReturnType<typeof classSeriesLedgers>> | null,
): Promise<ReadonlyMap<string, EventSeatPlan> | null> {
  const eventScope = isWebinar ? { webinarId: eventId } : { classId: eventId };
  const eventWrapper = await prisma.appointment.findFirst({
    where: eventScope,
    select: { id: true },
  });
  const cancel = () =>
    prisma.$transaction(async (tx) => {
      // One instant for the event's end, every seat's share and the sessions it releases.
      const releasedAt = new Date();
      const audit = {
        actorUserId: initiatedByUserId,
        reason: MODERATION_REASON,
        at: releasedAt,
      };
      // #1583 A-P0-05 — same shape as the exclusive arm above.
      try {
        if (isWebinar) {
          await transitionWebinarEvent(tx, {
            ...audit,
            where: { id: eventId },
            to: "CANCELLED",
            fromIn: EVENT_ALLOWED_FROM.CANCELLED,
          });
        } else {
          await transitionClassEvent(tx, {
            ...audit,
            where: { id: eventId },
            to: "CANCELLED",
            fromIn: EVENT_ALLOWED_FROM.CANCELLED,
          });
        }
      } catch (err) {
        if (err instanceof IllegalTransitionError) return null;
        throw err;
      }
      // Every seat the ban refunds is stamped owed in the cancel commit.
      const plans = await stampWholeEventRefundsOwed(tx, {
        kind: isWebinar ? "webinar" : "class",
        eventId,
        reason: GROUP_EVENT_REFUND_REASON,
        ledgers: ledgers ?? undefined,
        releasedAt,
      });
      await releaseEngagementOccurrences(
        tx,
        {
          appointment: eventScope,
          // A class seat keeps paying for a session that has ended, so that session stays and waits for its verdict.
          ...(!isWebinar && { NOT: deliveredUnjudgedWhere(releasedAt) }),
        },
        releasedAt,
        audit,
      );
      return plans;
    }, BAN_TX_OPTIONS);
  // Event key first (event → appointment), so no seat checkout commits a HELD
  // seat under the cancel's participant sweep.
  return withEventCheckoutLock(
    { appointmentType: isWebinar ? "WEBINAR" : "CLASS", eventId },
    () =>
      eventWrapper ? withAppointmentLock(eventWrapper.id, cancel) : cancel(),
  );
}

/**
 * #1780 D-5 — the class ledger for the refund, or `null` when it could not be
 * read. `null` is the whole-balance answer every door used before #1780, so a
 * transient read failure degrades to the old behaviour instead of losing the
 * refunds.
 *
 * THE FULL REFUND IS A DELIBERATE CHOICE, NOT THE CORRECT ARITHMETIC. Netting a
 * seat to `amount − unit × deliveredHeld` is the right answer; returning the
 * whole balance because the read failed is the second-best one, and it costs the
 * expert the share for every session actually taught. It is taken anyway
 * because the alternatives are worse: this runs once, inside a staff-triggered
 * moderation action, so deferring the event loses the cancellation AND the
 * refunds, and refunding nothing strands an innocent attendee's money on a
 * booking a moderator has already ended. A ban that under-refunds is a support
 * queue; a ban that over-refunds is a ledger line somebody reconciles.
 *
 * What is NOT permitted is doing that silently, which is what this function
 * exists to prevent. Three signals, deliberately distinct from one another and
 * from the per-seat refund failures:
 *
 *   1. `summary.refundedInFullOnUnreadableLedger` — the summary names the class
 *      and says the netting was skipped, so `refundsIssued` / `refundedPaise`
 *      cannot be read as a pro-rata result.
 *   2. A `failures` row under its own `kind`, so it is never counted as one
 *      failed seat among many.
 *   3. A durable `SystemEvent`. A `summary.failures` row rides the response of
 *      whoever pressed the button and a Sentry event evaporates; neither is
 *      findable when the reconciliation question arrives a week later, which is
 *      the only moment the question is asked.
 *
 * CORRECTION PATH: the admin whole-event refund door
 * (app/api/admin/refunds/route.ts) reads the ledger again and refunds a class
 * WITHOUT touching its status, so once the read works it nets the same seats to
 * the same shortfall and the operator tops up through there. No compensating
 * entry is written here — an automatic clawback would race a human reading the
 * same class.
 */
async function readClassSeriesLedgers(
  classId: string,
  ctx: { summary: BulkCancelSummary },
): Promise<ReturnType<typeof classSeriesLedgers> | null> {
  try {
    return await classSeriesLedgers(classId);
  } catch (error) {
    const reason = errMsg(error);
    ctx.summary.refundedInFullOnUnreadableLedger.push({ classId, reason });
    ctx.summary.failures.push({
      kind: "refund-ledger-unreadable",
      id: classId,
      error: `class series ledger unreadable, refunding every seat in full: ${reason}`,
    });
    await recordSystemErrorSafe({
      organizationId: null,
      category: "PAYMENT",
      summary: `Moderation refunded a class in full because its series ledger was unreadable; a person must reconcile the pro-rata shortfall (class ${classId})`,
      err: error,
      context: {
        classId,
        reason,
        // What the caller does with this `null`, stated on the durable row: the
        // refund that follows is every seat at its FULL balance, not the
        // pro-rata net. A reader reconciling the expert's earnings needs to
        // know which of the two they are looking at.
        fallbackRefundBasis:
          "full balance for every seat (pro-rata netting skipped)",
      },
    });
    captureModerationError(error);
    return null;
  }
}

async function cancelGroupEvent(
  kind: "webinar-event" | "class-event",
  eventId: string,
  ctx: { initiatedByUserId: string; summary: BulkCancelSummary },
) {
  const isWebinar = kind === "webinar-event";

  // #1780 D-5 — each class seat's ledger, read BEFORE `casCancelGroupEvent`
  // releases the sessions: `seatLedger` counts only rows with `deletedAt: null`,
  // so a read taken after the release sees an empty series and every seat looks
  // as though it was owed a full refund. A webinar still refunds every seat in
  // full, so there is no ledger to read for it.
  //
  // A failed read must not cost the ban its refunds, so it falls back to the
  // whole-balance behaviour this door always had — an over-refund on a
  // partly-delivered class, taken deliberately rather than computed, and never
  // silently: `readClassSeriesLedgers` records it three ways and names the
  // correction door. A webinar's `null` is not a failure and is not recorded as
  // one, because this helper is only reached for a class.
  const seriesLedgers = isWebinar
    ? null
    : await readClassSeriesLedgers(eventId, ctx);

  const wrapper = isWebinar
    ? null
    : await prisma.appointment.findFirst({
        where: { classId: eventId },
        select: { id: true },
      });
  const hadExtras = !!wrapper && (await hasExtrasAhead(prisma, wrapper.id));
  const plans = await casCancelGroupEvent(
    isWebinar,
    eventId,
    ctx.initiatedByUserId,
    seriesLedgers,
  );
  if (!plans) return;

  ctx.summary.engagementsCancelled += 1;

  // Whole-event moderation cancel refunds EVERY attendee in full via the
  // reversal engine (#776 §C): org-funded seats reverse in-ledger (CLASS_MULTI),
  // card/mock seats credit the gateway. The old per-payment refundPayment loop
  // failed org-funded seats (createRefund → UNKNOWN_GATEWAY on a synthetic id).
  //
  // These two totals are "money that moved", and for a class whose ledger read
  // they are money that moved TOO MUCH. `refundedInFullOnUnreadableLedger` is
  // what separates the two readings; the totals are deliberately not adjusted,
  // because understating them would misreport the refunds that really were issued
  // to the attendees who were owed them.
  const eventRefund = await refundWholeEventPayments(
    isWebinar ? "webinar" : "class",
    eventId,
    GROUP_EVENT_REFUND_REASON,
    ctx.initiatedByUserId,
    { plans },
  );
  ctx.summary.refundsIssued += eventRefund.refundsIssued;
  ctx.summary.refundedPaise += eventRefund.refundedPaise;
  for (const f of eventRefund.failures) {
    ctx.summary.failures.push({
      kind: "refund",
      id: f.paymentId,
      error: f.error,
    });
  }

  // Light query for attendee notification (the helper doesn't return userIds).
  const attendees = await prisma.payment.findMany({
    where: {
      appointment: isWebinar ? { webinarId: eventId } : { classId: eventId },
      paymentStatus: "SUCCEEDED",
      OR: [{ amountPaise: { gt: 0 } }, PAID_BY_MEMBER_WHERE],
    },
    select: {
      userId: true,
      // Every attendee of one event shares its org-ness, so the first row
      // decides the scope for the whole batch.
      appointment: { select: { id: true, organizationId: true } },
    },
  });
  // #1580 C-P1-5 — the event's accepted collaborators lose it too.
  const collaboratorIds = await collaboratorUserIdsForEvent(
    isWebinar ? "webinar" : "class",
    eventId,
  );
  const attendeeIds = Array.from(
    new Set([...attendees.map((p) => p.userId), ...collaboratorIds]),
  );
  if (attendeeIds.length > 0) {
    // With collaborators but no paid seat there is no attendee row to read
    // the org from; the event's appointment carries it either way (#1593).
    const eventAppointment =
      attendees[0]?.appointment ??
      (await prisma.appointment.findFirst({
        where: isWebinar ? { webinarId: eventId } : { classId: eventId },
        select: { id: true, organizationId: true },
      }));
    const eventOrgId = eventAppointment?.organizationId ?? null;
    await notifyAppointmentCancelled(
      attendeeIds,
      {
        ...notificationScope(eventOrgId),
        appointmentId: eventAppointment?.id,
        appointmentType: isWebinar ? "WEBINAR" : "CLASS",
        expertName: "Expert",
        learnerName: "Attendee",
        // #536 — the event's own title is not loaded on this path, so the
        // session label stands in rather than a placeholder.
        planTitle: planTitleOrSessionLabel(
          null,
          isWebinar ? "WEBINAR" : "CLASS",
        ),
        dashboardUrl: notificationHref(eventOrgId, "appointments"),
        reason: reasonWithExtras("MODERATION", hadExtras),
        cancelledBy: "system",
      },
      { required: { kind: "CANCELLED_BY_STAFF", recipients: attendeeIds } },
    );
    // #1653 — the email twin, keyed by the event's appointment so a
    // re-run does not send twice; the sender never throws.
    if (eventAppointment) {
      await sendAppointmentCancelledEmail(
        {
          appointmentId: eventAppointment.id,
          userIds: attendeeIds,
          // Required only for seat holders; collaborators' copies follow their switch, unlike the bell.
          attendeeUserIds: attendees.map((p) => p.userId),
          onCalendar: true,
          cancelledBy: "Familiarise",
          reason: reasonWithExtras("Account moderation", hadExtras),
          dashboardUrl: notificationHref(eventOrgId, "appointments"),
        },
        EMAIL_BUDGET_MS.JOB,
      );
    }
  }
}

async function removeAttendee(
  kind: "webinar-attendance" | "class-attendance",
  eventId: string,
  targetUserId: string,
  ctx: { initiatedByUserId: string; summary: BulkCancelSummary },
) {
  const isWebinar = kind === "webinar-attendance";
  const eventFilter = isWebinar ? { webinarId: eventId } : { classId: eventId };
  const now = new Date();

  // #1554 — a seat is released by status; the release matches zero rows when
  // the target is not (or no longer) on the roster, so nothing is refunded.
  const unended = await prisma.appointmentOccurrence.count({
    where: { appointment: eventFilter, ...unendedSlot(now) },
  });
  if (unended === 0) return;
  const eventWrapper = await prisma.appointment.findFirst({
    where: eventFilter,
    select: { id: true },
  });
  if (!eventWrapper) return;
  // The seat release serialises with the event's own cancel,
  // and the seat's refund is stamped owed in the same commit as the release.
  const removal = await withAppointmentLock(eventWrapper.id, () =>
    prisma.$transaction(async (tx) => {
      // The release is recorded at the instant the share is priced at.
      const released = await releaseParticipant(
        tx,
        { appointmentId: eventWrapper.id, userId: targetUserId },
        {
          history: {
            reason: "banned",
            actorUserId: ctx.initiatedByUserId,
            at: now,
          },
        },
      );
      if (released === 0) return null;
      if (!isWebinar) await syncExtraSeats(tx, eventWrapper.id, now);
      // No amount floor: a seat paid entirely in credits is owed its restoration.
      const seatPayment = await tx.payment.findFirst({
        where: {
          userId: targetUserId,
          appointment: eventFilter,
          paymentStatus: "SUCCEEDED",
          // A retired row is refused by the front door.
          deletedAt: null,
        },
        select: {
          id: true,
          amountPaise: true,
          originalAmountPaise: true,
          paymentIntent: true,
          createdAt: true,
          ...REFUNDABLE_BALANCE_SELECT,
        },
      });
      // A seat that was free to begin with owes nothing and writes no refund.
      const paid =
        seatPayment &&
        !isPriceFreePayment({
          paymentIntent: seatPayment.paymentIntent,
          amountPaise: Number(seatPayment.amountPaise),
          listPricePaise: Number(seatPayment.originalAmountPaise),
        })
          ? seatPayment
          : null;
      // The seat's undelivered sessions as of the ban; a delivered one keeps
      // its pay, and a session under way is not delivered.
      const share = paid
        ? await releasedSeatOwedTx(tx, {
            appointmentId: eventWrapper.id,
            userId: targetUserId,
            payment: paid,
            releasedAt: now,
            cause: "moderation",
            openVoidsWait: true,
          })
        : null;
      const owed =
        paid && share
          ? moderationRefundOwed(eventWrapper.id, paid.id, share.amountPaise)
          : null;
      const held = owed ? await stampOwedOrHeld(tx, owed) : null;
      // First writer wins: the owed refund already on the payment is the one driven.
      return { owed: held ? null : owed, held };
    }, BAN_TX_OPTIONS),
  );
  if (!removal) return;
  ctx.summary.attendeeRemovals += 1;
  if (removal.held) ctx.summary.refundsAlreadyOwed.push(removal.held);
  if (removal.owed) {
    await issueOwedRefund(removal.owed, ctx.initiatedByUserId, ctx.summary);
  }
}

/** A cancelled plan's kept tranches start their hold; a failure is recorded, never thrown. */
async function stampKeptTranches(
  paymentId: string,
  now: Date,
  summary: BulkCancelSummary,
): Promise<void> {
  try {
    await stampTranchesOnCancel(prisma, { paymentId, now });
  } catch (error) {
    summary.failures.push({
      kind: "tranche-hold",
      id: paymentId,
      error: errMsg(error),
    });
    await recordSystemErrorSafe({
      organizationId: null,
      category: "PAYMENT",
      summary: `Failed to stamp mentorship tranches after a moderation cancel for payment ${paymentId}`,
      err: error,
      context: { paymentId },
    });
  }
}

/** Drives the stamped marker; true once the money is back or nothing was left to return. */
async function issueOwedRefund(
  owed: RefundOwedMarker,
  initiatedByUserId: string,
  summary: BulkCancelSummary,
): Promise<boolean> {
  // The rail-aware front door, under the marker's key: a failure stays on the
  // marker for the retry sweep instead of being lost with this run.
  const outcome = await driveRefundOwed(owed, { initiatedByUserId });
  if (outcome.kind === "refunded" || outcome.kind === "replayed") {
    summary.refundsIssued += 1;
    summary.refundedPaise += outcome.refund.amountRefundedPaise;
    return outcome.refund.status !== "PENDING";
  }
  if (outcome.kind === "settled") return true;
  const error =
    outcome.kind === "failed"
      ? outcome.error
      : new Error(`Payment ${owed.paymentId} has an open dispute`);
  summary.failures.push({
    kind: "refund",
    id: owed.paymentId,
    error: errMsg(error),
  });
  // A modelled refusal is recorded on the summary for staff and reported
  // `expected` (FAMILIARISE_WEB-3D).
  const modelled = outcome.kind === "blocked" || isModelledRefundRefusal(error);
  reportSentryError(error, {
    subsystem: "moderation",
    op: "cancel-user-engagements.refund",
    expected: modelled,
    ...(modelled ? { level: "warning" as const } : {}),
  });
  return false;
}
