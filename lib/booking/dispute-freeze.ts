/**
 * What a payment dispute does to the plan it was raised on. While it is open
 * the plan is frozen: its placed sessions go back to the plan and no door
 * places a new one. The freeze marks the plan when it is applied, and the
 * verdict follows the money: settled in the platform's favour, a plan that
 * was marked resumes with its end moved out by the time since the mark;
 * settled against it, the plan ends and the plan-end pass settles what is left.
 */
import { OccurrenceCompletionStatus, Prisma } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { bookingIsFrozen } from "@/lib/payments/dispute-guard";
import { disputeKeepsBookingFrozen } from "@/lib/payments/dispute-status";
import {
  LIVE_MENTORSHIP_STATUSES,
  transitionOccurrenceCompletion,
  transitionRescheduleRequest,
} from "@/lib/booking/transitions";
import { settleParentAfterReschedule } from "@/lib/booking/reschedule-restore";
import {
  flushBackupInterestNotices,
  stageNoticesForFreedWindows,
  type StagedBackupInterestNotices,
} from "@/lib/booking/backup-interest";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import { mentorshipPlanEnd } from "@/lib/booking/entitlement";
import { followPlanEnd } from "@/lib/booking/renewal-window";
import { renewalLine } from "@/lib/booking/plan-session-notice-copy";
import { DISPUTE_FREEZE_REASON } from "@/lib/booking/released-sessions";
import { releaseParticipant } from "@/lib/booking/participants";
import { endExtrasOfPaidBackPlan } from "@/lib/booking/extra-session-end";
import { syncExtraSeats } from "@/lib/booking/extra-session-seats";
import { stageSeatOpenedNotices } from "@/lib/booking/event-waitlist";
import { persistSeatRevocationInTx } from "@/lib/stream/access-revocation";
import { releasedSeatOwedTx } from "@/lib/payments/operations/event-refunds";
import { netHeldTopUpsOfDisputeReturnTx } from "@/lib/backoffice/top-up-hold";
import {
  DISPUTE_LOST_KEY_PREFIX,
  returnsUndeliveredSessionsOf,
} from "@/lib/booking/class-series";
import {
  netOwedOfDisputeReturn,
  stampOwedOrHeld,
} from "@/lib/payments/operations/refund-owed";
import {
  disputeAwaitsFigure,
  disputeReturnedPaise,
  REFUNDABLE_BALANCE_SELECT,
} from "@/lib/payments/refundable-balance";
import { readPaidByMember } from "@/lib/payments/billing/paid-by-member";
import { DISPUTE_LOST_REFUND_REASON } from "@/lib/payments/refund-reasons";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { NOVU_WORKFLOWS, type AnnouncementPayload } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import type { StagedTrigger } from "@/lib/novu/outbox";
import {
  DEFAULT_NOTIFICATION_TIMEZONE,
  formatNotificationDateTime,
  planTitleOrSessionLabel,
  resolveRecipientTimezones,
} from "@/lib/novu/humanize";
import { formatCurrencyAmount } from "@/utils/formatting";
import { appointmentItemHref, notificationHref } from "@/lib/novu/resolve-href";
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";

const FREEZE_EMAIL_REASON =
  "a payment dispute was opened on this plan, so its upcoming sessions went back to the plan and none can be booked until the bank decides";

const formatCount = (n: number) =>
  n === 1 ? "1 upcoming session" : `${n} upcoming sessions`;

/**
 * The plan's freeze marks, one history row each on the mentorship: paused
 * when a freeze is first applied, then resumed or ended by the verdict. The
 * plan is paused while its latest mark is the pause, since that row's time.
 */
export const PLAN_FREEZE_MARK = {
  paused: "PAYMENT_DISPUTE_PAUSED",
  resumed: "PAYMENT_DISPUTE_RESUMED",
  ended: "PAYMENT_DISPUTE_ENDED",
} as const;

type MarkedPlan = {
  id: string;
  status: string;
  appointmentId: string;
  organizationId: string | null;
};

/** When the plan was paused, or null when it is not paused now. */
async function pausedSince(
  tx: Pick<Tx, "bookingStatusHistory">,
  mentorshipId: string,
): Promise<Date | null> {
  const last = await tx.bookingStatusHistory.findFirst({
    where: {
      entity: "MENTORSHIP",
      entityId: mentorshipId,
      reason: { in: Object.values(PLAN_FREEZE_MARK) },
    },
    orderBy: { createdAt: "desc" },
    select: { reason: true, createdAt: true },
  });
  return last?.reason === PLAN_FREEZE_MARK.paused ? last.createdAt : null;
}

async function markPlan(
  tx: Pick<Tx, "bookingStatusHistory">,
  plan: MarkedPlan,
  reason: (typeof PLAN_FREEZE_MARK)[keyof typeof PLAN_FREEZE_MARK],
  at: Date,
): Promise<void> {
  await tx.bookingStatusHistory.create({
    data: {
      entity: "MENTORSHIP",
      entityId: plan.id,
      appointmentId: plan.appointmentId,
      organizationId: plan.organizationId,
      fromStatus: plan.status,
      toStatus: plan.status,
      reason,
      createdAt: at,
    },
  });
}

const FROZEN_PLAN_SELECT = {
  id: true,
  organizationId: true,
  mentorship: {
    select: {
      id: true,
      status: true,
      requestedBy: { select: { user: { select: { id: true, name: true } } } },
      mentorshipPlan: {
        select: {
          title: true,
          expertProfile: {
            select: { user: { select: { id: true, name: true } } },
          },
        },
      },
    },
  },
} satisfies Prisma.AppointmentSelect;

/** What the freeze staged in its transaction; the caller attempts it after the commit. */
export interface StagedFreezeNotices {
  bells: (StagedTrigger | null)[];
  emails: StagedRecipientEmail[];
  waiters: StagedBackupInterestNotices;
}

/**
 * Returns to the plan everything placed on it: an open reschedule proposal is
 * closed at no cost to either side's cap, every session placed in the future
 * (and every one the proposal had released) is cancelled without a strike or
 * a spent allowance, and the host's waiters are staged for the freed time.
 */
async function returnPlacedSessions(
  tx: Tx,
  plan: { id: string; organizationId: string | null },
  now: Date,
) {
  const proposal = await tx.rescheduleRequest.findFirst({
    where: { openForAppointmentId: plan.id },
    select: {
      id: true,
      appointmentId: true,
      createdAt: true,
      originStatus: true,
      releasedOccurrenceIds: true,
      appointment: { select: { consultationId: true, mentorshipId: true } },
    },
  });
  if (proposal) {
    // The note is what the reschedule caps read: this close costs nobody a move.
    await transitionRescheduleRequest(tx, {
      where: { id: proposal.id },
      to: "EXPIRED",
      reason: DISPUTE_FREEZE_REASON,
      data: { resolutionNote: DISPUTE_FREEZE_REASON },
    });
    await settleParentAfterReschedule(tx, proposal, {
      actorUserId: null,
      reason: DISPUTE_FREEZE_REASON,
      op: "dispute-freeze",
    });
  }

  const released = await tx.appointmentOccurrence.findMany({
    where: {
      appointmentId: plan.id,
      deletedAt: null,
      OR: [
        {
          completionStatus: OccurrenceCompletionStatus.SCHEDULED,
          startsAt: { gt: now },
        },
        ...(proposal
          ? [
              {
                id: { in: proposal.releasedOccurrenceIds },
                completionStatus: OccurrenceCompletionStatus.RESCHEDULED,
              },
            ]
          : []),
      ],
    },
    orderBy: { startsAt: "asc" },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      expertProfileId: true,
    },
  });
  if (released.length > 0) {
    await transitionOccurrenceCompletion(tx, {
      where: {
        id: { in: released.map((row) => row.id) },
        appointmentId: plan.id,
        deletedAt: null,
      },
      to: OccurrenceCompletionStatus.CANCELLED,
      fromIn: [
        OccurrenceCompletionStatus.SCHEDULED,
        OccurrenceCompletionStatus.RESCHEDULED,
      ],
      actorUserId: null,
      reason: DISPUTE_FREEZE_REASON,
      organizationId: plan.organizationId,
      appointmentId: plan.id,
      allowZero: true,
    });
  }

  const waiters: StagedBackupInterestNotices = { bells: [], emails: [] };
  const byHost = new Map<string, typeof released>();
  for (const row of released) {
    if (!row.expertProfileId) continue;
    byHost.set(row.expertProfileId, [
      ...(byHost.get(row.expertProfileId) ?? []),
      row,
    ]);
  }
  for (const [host, rows] of byHost) {
    const staged = await stageNoticesForFreedWindows(tx, host, rows);
    waiters.bells.push(...staged.bells);
    waiters.emails.push(...staged.emails);
  }

  return { released, waiters };
}

/**
 * Freezes the plan a disputed payment bought. Safe to apply whenever a live
 * dispute is met: an open reschedule proposal is closed at no cost to either
 * side's cap, every session placed in the future (and every one the proposal
 * had released) goes back to the plan, and the host's waiters are told. The
 * first application marks the plan paused and stages one notice to each side;
 * a later one finds the mark and tells neither side again. It acts only while
 * the dispute, read in this transaction, still keeps the booking frozen: live,
 * or decided against the platform with no figure yet. Null when there is
 * nothing to send, and for any other booking: a consultation keeps its one
 * session, and a class or webinar seat is suspended at the room door.
 */
export async function freezePlanForDispute(
  tx: Tx,
  args: { paymentId: string; disputeRowId: string; now: Date },
): Promise<StagedFreezeNotices | null> {
  // A verdict with its figure that committed first leaves nothing to pause; one racing this read conflicts under Serializable.
  const dispute = await tx.dispute.findUnique({
    where: { id: args.disputeRowId },
    select: { status: true, deductedAmountPaise: true },
  });
  if (!dispute || !disputeKeepsBookingFrozen(dispute)) return null;
  const payment = await tx.payment.findUnique({
    where: { id: args.paymentId },
    select: { appointment: { select: FROZEN_PLAN_SELECT } },
  });
  const wrapper = payment?.appointment;
  const sub = wrapper?.mentorship;
  if (!wrapper || !sub || !LIVE_MENTORSHIP_STATUSES.includes(sub.status)) {
    return null;
  }
  const alreadyPaused = (await pausedSince(tx, sub.id)) !== null;

  const { released, waiters } = await returnPlacedSessions(
    tx,
    wrapper,
    args.now,
  );

  if (alreadyPaused) {
    return released.length > 0 ? { bells: [], emails: [], waiters } : null;
  }
  await markPlan(
    tx,
    {
      id: sub.id,
      status: sub.status,
      appointmentId: wrapper.id,
      organizationId: wrapper.organizationId,
    },
    PLAN_FREEZE_MARK.paused,
    args.now,
  );

  const expert = sub.mentorshipPlan.expertProfile?.user;
  const learner = sub.requestedBy?.user;
  const userIds = [expert?.id, learner?.id].filter(
    (id): id is string => typeof id === "string",
  );
  const dashboardUrl = appointmentItemHref(wrapper.id);
  const title = sub.mentorshipPlan.title;
  const bells = await stagePlanBells(tx, userIds, {
    key: `dispute-freeze:${args.disputeRowId}`,
    payload: {
      title: "Plan paused by a payment dispute",
      content:
        released.length > 0
          ? `A payment dispute was opened on ${title}. Its ${formatCount(released.length)} went back to the plan, and no session can be booked until the bank decides.`
          : `A payment dispute was opened on ${title}. No session can be booked on it until the bank decides.`,
      linkUrl: dashboardUrl,
    },
  });
  // An email names a session only when one was cancelled.
  const emails =
    released.length > 0
      ? await stageAppointmentCancelledEmail(tx, {
          appointmentId: wrapper.id,
          userIds,
          attendeeUserIds: [learner?.id],
          onCalendar: true,
          startsAt: released[0].startsAt,
          cancelledBy: "Familiarise",
          reason: FREEZE_EMAIL_REASON,
          dashboardUrl,
        })
      : [];
  return { bells, emails, waiters };
}

/** One bell per recipient under the general notice, keyed per recipient. */
async function stagePlanBells(
  tx: Tx,
  userIds: readonly string[],
  notice: { key: string; payload: AnnouncementPayload },
): Promise<(StagedTrigger | null)[]> {
  const bells: (StagedTrigger | null)[] = [];
  for (const userId of userIds) {
    bells.push(
      await stageBell(tx, {
        workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
        recipients: [userId],
        payload: notice.payload,
        dedupeKey: `${notice.key}:${userId}`,
      }),
    );
  }
  return bells;
}

/**
 * Applies the freeze in its own transaction and sends its notices after the
 * commit: for a caller outside the dispute's own transaction, such as the poll
 * of stored disputes.
 */
export async function ensurePlanFrozenForDispute(args: {
  paymentId: string;
  disputeRowId: string;
}): Promise<void> {
  const staged = await withSerializableRetry(() =>
    prisma.$transaction(
      (tx) => freezePlanForDispute(tx, { ...args, now: new Date() }),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  if (staged) await flushFreezeNotices(staged);
}

/** The attempt after the freeze committed. Never throws: the outbox relays deliver a miss. */
export async function flushFreezeNotices(
  staged: StagedFreezeNotices,
): Promise<void> {
  await flushNotificationsAfter(
    {
      bells: staged.bells,
      emails: [{ rows: staged.emails, emailType: "APPOINTMENT_CANCELLED" }],
    },
    "dispute-freeze",
  );
  await flushBackupInterestNotices(staged.waiters);
}

const VERDICT_SELECT = {
  id: true,
  userId: true,
  amountPaise: true,
  paymentIntent: true,
  createdAt: true,
  parentPaymentId: true,
  refunds: REFUNDABLE_BALANCE_SELECT.refunds,
  disputes: {
    select: {
      ...REFUNDABLE_BALANCE_SELECT.disputes.select,
      id: true,
    },
  },
  appointment: {
    select: {
      id: true,
      organizationId: true,
      classId: true,
      webinarId: true,
      appointmentType: true,
      class: { select: { classPlan: { select: { title: true } } } },
      webinar: { select: { webinarPlan: { select: { title: true } } } },
      mentorship: {
        select: {
          id: true,
          status: true,
          planEndsAt: true,
          schedulingPeriodStartsAt: true,
          schedulingTimezone: true,
          requestedBy: { select: { user: { select: { id: true } } } },
          mentorshipPlan: {
            select: {
              durationInMonths: true,
              title: true,
              expertProfile: { select: { user: { select: { id: true } } } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.PaymentSelect;

type VerdictArgs = {
  paymentId: string;
  /** The dispute's row id: it keys the refund a lost seat is still owed. */
  disputeRowId: string;
  settledAs: "won" | "lost";
  now: Date;
};
const readDisputedPayment = (tx: Tx, paymentId: string) =>
  tx.payment.findUnique({ where: { id: paymentId }, select: VERDICT_SELECT });
type DisputedPayment = NonNullable<
  Awaited<ReturnType<typeof readDisputedPayment>>
>;
type DisputedBooking = NonNullable<DisputedPayment["appointment"]>;

/**
 * Locks the class or webinar seat behind a disputed payment, a member's own payment beside it included. A lost verdict
 * takes it before it writes any payment or journal, the order a ban takes them in, so the two cannot deadlock.
 */
export async function lockDisputedSeatTx(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT seat.id FROM "AppointmentParticipant" seat
    JOIN "Payment" disputed ON disputed.id = ${paymentId}
    JOIN "Payment" booking ON booking.id = COALESCE(disputed."parentPaymentId", disputed.id)
    JOIN "Appointment" event ON event.id = booking."appointmentId"
    WHERE seat."appointmentId" = event.id AND seat."userId" = booking."userId" AND seat.role = 'LEARNER'
      AND (event."classId" IS NOT NULL OR event."webinarId" IS NOT NULL)
    FOR UPDATE OF seat`;
}

/**
 * The booking's half of a dispute verdict. Callers run it once, in the
 * transaction whose compare-and-set records the verdict, a lost one after
 * {@link lockDisputedSeatTx}.
 */
export async function applyDisputeVerdictToBooking(
  tx: Tx,
  args: VerdictArgs,
): Promise<void> {
  const payment = await readDisputedPayment(tx, args.paymentId);
  if (!payment) return;
  if (args.settledAs === "lost") {
    const dispute = payment.disputes.find((d) => d.id === args.disputeRowId);
    const returnedPaise =
      dispute && !disputeAwaitsFigure(dispute)
        ? disputeReturnedPaise(dispute)
        : 0;
    const seat = seatOf(payment) ?? (await seatPaidByMember(tx, payment));
    if (seat) {
      await settleLostSeat(tx, seat, { ...args, returnedPaise });
      return;
    }
    await netOwedOfLoss(tx, payment, { ...args, returnedPaise });
  }
  const plan = payment.appointment?.mentorship;
  if (payment.appointment && plan) {
    await applyVerdictToPlan(tx, payment.appointment, plan, args);
  }
}

/** What a booking other than a seat still owes back comes off by what the bank returned, once. */
async function netOwedOfLoss(
  tx: Tx,
  payment: DisputedPayment,
  args: LossArgs,
): Promise<void> {
  // A member's own payment beside a booking was netted with the pay it stood behind (`takePayOfMemberLoss`).
  if (payment.parentPaymentId || args.returnedPaise <= 0) return;
  const left = await netOwedOfDisputeReturn(tx, payment.id, args.returnedPaise);
  await netHeldTopUpsOfDisputeReturnTx(tx, payment.id, {
    disputeRowId: args.disputeRowId,
    returnedPaise: left,
  });
  if (payment.appointment?.mentorship?.status !== "CANCELLED") return;
  const owed = await tx.payment.findUnique({
    where: { id: payment.id },
    select: { refundOwedKey: true },
  });
  // With nothing left to refund, no refund dates the pay a cancelled plan keeps.
  if (!owed?.refundOwedKey) {
    await stampTranchesOnCancel(tx, { paymentId: payment.id, now: args.now });
  }
}

/** A class or webinar seat and the payment that carries it. */
type DisputedSeat = { payment: DisputedPayment; booking: DisputedBooking };
const seatOf = (payment: DisputedPayment): DisputedSeat | null =>
  payment.appointment?.classId || payment.appointment?.webinarId
    ? { payment, booking: payment.appointment }
    : null;

/** The seat a member's own payment beside it paid whole; null where it paid for an extra session or a part of the price. */
async function seatPaidByMember(
  tx: Tx,
  { parentPaymentId }: DisputedPayment,
): Promise<DisputedSeat | null> {
  const parent =
    parentPaymentId && (await readDisputedPayment(tx, parentPaymentId));
  const seat = parent ? seatOf(parent) : null;
  if (!seat) return null;
  const paidWhole = await readPaidByMember(tx, [seat.payment]);
  return paidWhole.has(seat.payment.id) ? seat : null;
}

type LossArgs = VerdictArgs & {
  /** What the bank gave the learner back; 0 while it is unknown. */
  returnedPaise: number;
};

async function settleLostSeat(
  tx: Tx,
  seat: DisputedSeat,
  args: LossArgs,
): Promise<void> {
  const { payment } = seat;
  // The bank's return is the disputed payment's: on a seat its member paid beside it, their own payment's balance nets it.
  const returned = payment.id === args.paymentId ? args.returnedPaise : 0;
  // A refund the payment already owes comes off by the bank's return first, once, unless it is an
  // incident's; the seat's share then takes off the figure less what another obligation's marker absorbed.
  const owedBefore = await tx.payment.findUnique({
    where: { id: payment.id },
    select: { refundOwedKey: true },
  });
  const unabsorbed =
    returned > 0 ? await netOwedOfDisputeReturn(tx, payment.id, returned) : 0;
  const absorbedElsewhere =
    owedBefore?.refundOwedKey &&
    returnsUndeliveredSessionsOf(owedBefore.refundOwedKey, payment.id)
      ? 0
      : returned - unabsorbed;
  const ended = await endDisputedSeat(tx, seat, args, absorbedElsewhere);
  // A seat another door released before the figure left its share held behind another marker: the bank's return comes off it here.
  if (!ended) {
    await netHeldTopUpsOfDisputeReturnTx(tx, payment.id, {
      disputeRowId: args.disputeRowId,
      returnedPaise: unabsorbed,
    });
  }
}

/**
 * Settled in the platform's favour: a plan that was paused, and that no other
 * live dispute still holds, resumes with its end moved out by the time since
 * its pause mark, and both sides are told; a plan never paused is untouched.
 * Settled against it: whether or not the plan was paused, its placed sessions
 * and open proposal go back, with no pause recorded, and the plan ends now;
 * the plan-end pass tells both sides and pays only what is undelivered and
 * still held, which is nothing when the whole payment was lost. The rule for
 * a partly lost dispute is this branch.
 */
async function applyVerdictToPlan(
  tx: Tx,
  booking: DisputedBooking,
  sub: NonNullable<DisputedBooking["mentorship"]>,
  args: VerdictArgs,
): Promise<void> {
  // The payment is lost, so the free extras still ahead go too, also when the plan is already over.
  if (args.settledAs === "lost") {
    await endExtrasOfPaidBackPlan(tx, booking.id, { at: args.now });
  }
  if (!LIVE_MENTORSHIP_STATUSES.includes(sub.status)) return;
  const plan: MarkedPlan = {
    id: sub.id,
    status: sub.status,
    appointmentId: booking.id,
    organizationId: booking.organizationId,
  };
  const paused = await pausedSince(tx, sub.id);
  const endsAt = mentorshipPlanEnd(sub);
  if (args.settledAs === "lost") {
    // The plan-end pass waits for a placed session and an open proposal, so
    // the loss returns both here; the relay delivers the waiters' notices.
    await returnPlacedSessions(tx, booking, args.now);
    if (paused) await markPlan(tx, plan, PLAN_FREEZE_MARK.ended, args.now);
    if (endsAt.getTime() <= args.now.getTime()) return;
    // Closing a whole-plan proposal moves the plan off PENDING, so the write asks only that it is still live.
    await tx.mentorship.updateMany({
      where: {
        id: sub.id,
        status: { in: LIVE_MENTORSHIP_STATUSES },
        planEndsAt: sub.planEndsAt,
      },
      data: { planEndsAt: args.now },
    });
    return;
  }
  // Another dispute still open on the booking keeps the plan paused and its mark open.
  if (!paused || (await bookingIsFrozen(tx, { appointmentId: booking.id }))) {
    return;
  }
  const frozenMs = Math.max(0, args.now.getTime() - paused.getTime());
  const newEnd = new Date(endsAt.getTime() + frozenMs);
  const moved = await tx.mentorship.updateMany({
    where: { id: sub.id, status: sub.status, planEndsAt: sub.planEndsAt },
    data: { planEndsAt: newEnd },
  });
  if (moved.count === 0) return;
  const renewal = await followPlanEnd(tx, {
    mentorshipId: sub.id,
    from: endsAt,
    to: newEnd,
  });
  await markPlan(tx, plan, PLAN_FREEZE_MARK.resumed, args.now);

  // Staged with the verdict; the outbox relay delivers it.
  const userIds = [
    sub.mentorshipPlan.expertProfile?.user.id,
    sub.requestedBy?.user.id,
  ].filter((id): id is string => typeof id === "string");
  const zones = await resolveRecipientTimezones(userIds, tx);
  for (const userId of userIds) {
    const when = (at: Date) =>
      formatNotificationDateTime(
        at,
        zones.get(userId) ?? DEFAULT_NOTIFICATION_TIMEZONE,
      ) ?? at.toISOString();
    const side =
      userId === sub.requestedBy?.user.id ? ("learner" as const) : "host";
    await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
      recipients: [userId],
      payload: {
        title: "Plan resumed",
        content: [
          `The payment dispute on ${sub.mentorshipPlan.title} is closed, so sessions can be booked again. The plan now ends on ${when(newEnd)}.`,
          renewalLine(side, renewal, when),
        ]
          .filter(Boolean)
          .join(" "),
        linkUrl: notificationHref(booking.organizationId, "appointments"),
      } satisfies AnnouncementPayload,
      dedupeKey: `dispute-resumed:${sub.id}:${newEnd.getTime()}:${userId}`,
    });
  }
}

/** The refund a seat ended by a lost dispute is still owed, one per dispute and payment. */
export const disputeLostRefundKey = (disputeRowId: string, paymentId: string) =>
  `${DISPUTE_LOST_KEY_PREFIX}${disputeRowId}:pay:${paymentId}`;

/**
 * A class or webinar seat whose dispute was lost ends: the seat is released,
 * its room access is revoked, the place it held opens to the waitlist, and
 * what is undelivered and still held, net of what the bank returned, is
 * stamped owed for the refund sweep; behind an incident's owed refund it is
 * recorded as a held top-up the sweep stamps once that refund is made. A
 * payment lost in full is owed nothing; on a seat its member paid whole the
 * share is of the price, and its refund sends only what the bank left while it
 * frees the limit. Its learner is told.
 * The event runs on for every other seat. False when no live seat was ended.
 */
async function endDisputedSeat(
  tx: Tx,
  { payment, booking }: DisputedSeat,
  args: LossArgs,
  returnAbsorbedPaise: number,
): Promise<boolean> {
  const appointmentId = booking.id;
  const seat = await tx.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      userId: payment.userId,
      role: "LEARNER",
      status: { in: ["HELD", "CONFIRMED", "ATTENDED"] },
    },
    select: { id: true, status: true },
  });
  if (!seat) return false;
  const released = await releaseParticipant(
    tx,
    { id: seat.id, role: "LEARNER" },
    {
      fromIn: [seat.status],
      history: {
        reason: "payment_dispute_lost",
        actorUserId: null,
        at: args.now,
      },
    },
  );
  if (released === 0) return false;
  await syncExtraSeats(tx, appointmentId, args.now);
  await persistSeatRevocationInTx(tx, appointmentId, [payment.userId]);
  await stageSeatOpenedNotices(tx, appointmentId, new Date());
  await tellSeatEnded(tx, { payment, booking }, args);
  const owed = await releasedSeatOwedTx(tx, {
    appointmentId,
    userId: payment.userId,
    payment,
    releasedAt: args.now,
    cause: "payment dispute lost",
    openVoidsWait: true,
    returnAbsorbedPaise,
  });
  // Another door's refund still owed keeps the payment; this share is then recorded for a person.
  if (owed?.amountPaise) {
    await stampOwedOrHeld(tx, {
      paymentId: payment.id,
      amountPaise: owed.amountPaise,
      key: disputeLostRefundKey(args.disputeRowId, payment.id),
      reason: DISPUTE_LOST_REFUND_REASON,
    });
  }
  return true;
}

/** The learner hears that the seat ended and why; an organisation that pays for its members hears nothing. */
async function tellSeatEnded(
  tx: Tx,
  { payment, booking }: DisputedSeat,
  args: LossArgs,
): Promise<void> {
  const title = planTitleOrSessionLabel(
    booking.class?.classPlan.title ?? booking.webinar?.webinarPlan.title,
    booking.appointmentType,
  );
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
    recipients: [payment.userId],
    payload: {
      title: "Your seat has ended",
      content: `Your bank gave you back ${formatCurrencyAmount(args.returnedPaise, SETTLEMENT_CURRENCY)} for ${title}, so your seat has ended. You can no longer join its sessions or its chat.`,
      linkUrl: notificationHref(booking.organizationId, "appointments"),
    } satisfies AnnouncementPayload,
    dedupeKey: `dispute-seat-ended:${args.disputeRowId}`,
    entityRef: `appointment:${booking.id}`,
    required: "SEAT_RELEASED",
  });
}
