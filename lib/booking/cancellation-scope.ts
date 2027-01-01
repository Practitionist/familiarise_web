/**
 * Resolve the refund facts for a WHOLE booking, not one appointment (#1006).
 *
 * Cancellation is a whole-booking act. Since #1554 every booking is ONE
 * Appointment wrapper with N occurrence rows: a mentorship's wrapper carries
 * its Payment and gains an occurrence per allocated session, and a class's
 * wrapper carries every attendee's Payment and one participant row per seat
 * (a seat's own ledger is lib/booking/class-series.ts, #1780).
 *
 * The cancel route used to read the payment, the frozen policy snapshot and
 * the start time straight off the appointment it was handed, so:
 *
 *   - cancelling a mentorship refunded NOTHING. The dashboards target the
 *     next actionable session, which never carries a Payment, so the route
 *     found no payment and skipped the refund block entirely while still
 *     cancelling every slot and the mentorship itself.
 *   - the refund tier depended on WHICH session you cancelled from, and was
 *     computed from the earliest slot including already-delivered ones — so a
 *     live mentorship whose first session is in the past always scored 0%.
 *
 * This module answers those questions once, against every appointment of the
 * booking: which payment funds it, whose terms were frozen at purchase, when
 * the next undelivered session starts, and how much has already been consumed.
 */

import {
  atSessionPrice,
  type PaidByMember,
} from "@/lib/payments/billing/paid-by-member";
import { quotePayers } from "@/lib/payments/billing/plan-payers-read";
import {
  payersShare,
  type PlanPayers,
} from "@/lib/payments/operations/plan-payers";
import { Prisma, type OccurrenceOutcome } from "@prisma/client";

import prisma, { type Db, type Tx } from "@/lib/prisma";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import {
  isCompletedOccurrence,
  sessionsTotalOf,
  sessionShareOf,
} from "@/lib/booking/entitlement";
import type {
  CancellationPolicyTerms,
  ScheduledStart,
} from "@/lib/payments/operations/cancellation-policy";
import {
  POLICY_TERMS_INCLUDE,
  termsFromPolicyRow,
} from "@/lib/payments/operations/cancellation-policy-store";
import {
  goodwillRoomPaise,
  readPlanAdvancesPaise,
  readRemovedSessionsPaise,
} from "@/lib/booking/plan-advances";
import { parkedSessionIds } from "@/lib/booking/awaiting-decision";
import { classOwesUntimedSession } from "@/lib/booking/class-completion";
import { isSettleableVoidVerdict } from "@/lib/booking/misses";
import { isDelivered } from "@/lib/booking/class-series";
import { outagesRefundedByName } from "@/lib/booking/plan-refund";
import { countedReleases } from "@/lib/booking/released-sessions";
import {
  cancelWindowState,
  type SessionWindowState,
} from "@/lib/booking/session-window";
import { resolveRoomEndsAt } from "@/lib/meetings/duration-cap";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";

/** Slots that still represent an undelivered session. */
const LIVE_SLOT_STATUSES = ["SCHEDULED", "RESCHEDULED"] as const;

/** The refund quote's "next session" set: undelivered slots, never a voided or settled one. */
export const LIVE_SLOT_WHERE = {
  deletedAt: null,
  completionStatus: { in: [...LIVE_SLOT_STATUSES] },
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/** A session the platform's own failure voided, declared or judged. */
const isOutageVoid = (s: {
  completionStatus: string;
  outcome: string | null;
}): boolean =>
  s.completionStatus === "VOIDED" && s.outcome === "PLATFORM_OUTAGE";

/** A plan session its expert confirmedly missed: owed in full, whatever an organisation's ladder says. */
const isExpertAbsentVoid = (s: {
  completionStatus: string;
  outcome: OccurrenceOutcome | null;
  outcomeConfirmedAt: Date | null;
}): boolean =>
  s.completionStatus === "VOIDED" &&
  s.outcome === "HOST_ABSENT" &&
  isSettleableVoidVerdict(s);

/** A live session in a voided one's place (the same ordinal) makes it up. */
const MAKE_UP_STATUSES: ReadonlySet<string> = new Set([
  "SCHEDULED",
  "COMPLETED",
  "UNVERIFIED",
]);

/** A payment that funds its booking now: captured and not retired. */
export const LIVE_SUCCEEDED_PAYMENT_WHERE = {
  paymentStatus: "SUCCEEDED",
  deletedAt: null,
} as const satisfies Prisma.PaymentWhereInput;

export type BookingRefundContext = {
  /** The single SUCCEEDED payment funding this booking (zero-amount credit-funded included), if any. */
  paidPayment: {
    id: string;
    /** Its member pays it whole: the amounts here are of the session's price, and all that goes back is theirs. */
    paidByMember: PaidByMember | null;
    /** Gross captured — the base the policy percentage applies to. */
    amountPaise: number;
    /** #1161 — free_ (credit-funded) detection for the restoration rail. */
    paymentIntent: string;
    /** The plan price before discounts, credits and tax; zero on a free booking. */
    listPricePaise: number;
    /**
     * Gross less anything already given back. Callers must clamp to this: a
     * percentage of the gross overshoots on a payment with an earlier partial
     * refund, and the refund operation rejects the whole request rather than
     * paying the remainder.
     */
    refundablePaise: number;
    /** Goodwill given on it that has covered no money owed yet. */
    goodwillPaise: number;
  } | null;
  /**
   * #1499 — the terms the buyer was sold under, loaded from the immutable policy
   * version the booking points at. Always populated: a booking with no policy row
   * resolves to the platform ladder rather than to null, so no caller has to.
   */
  policy: CancellationPolicyTerms;
  /**
   * Hours until the earliest session that has not been delivered or cancelled,
   * capped by the shortest notice the learner gave when moving that session;
   * null when the booking has no live session at all.
   */
  hoursUntilNextSession: number | null;
  /** Sessions the cancel refunds nothing for: COMPLETED, UNVERIFIED, and a plan's `awaitingVerdictIds`, each once. */
  sessionsCompleted: number;
  /**
   * A plan's sessions the cancel leaves in place for their verdict, which refunds one that was not held: ended and
   * not judged, or voided against someone with no confirmation yet. Empty for any other booking.
   */
  awaitingVerdictIds: string[];
  /** Sessions still owed to the buyer. */
  sessionsRemaining: number;
  /**
   * the plan entitlement a mentorship was sold as (the frozen
   * `Subscription.sessionsTotal`, or the plan's total for an older row); null
   * for every other booking, which quotes off its slots.
   */
  sessionsTotal: number | null;
  /** Sessions a support or incident refund took off the plan (0 for any other booking). */
  sessionsRefunded: number;
  /**
   * One entry (soonest notice first) per session a plan cancel prices at a
   * notice tier: each confirmed session, and each session released for a move
   * at its original start, with the notice the learner gave when they
   * released it.
   */
  scheduledStarts: ScheduledStart[];
  /** The instant `scheduledStarts` were measured at; the quote reads the same clock. */
  quotedAtMs: number;
  /**
   * Mentorships: what the payment already got back for single voided
   * sessions, and money-only refunds not marked as goodwill. A session-count remedy
   * and an incident's refund are counted through `sessionsRefunded` instead, never both.
   */
  alreadyRefundedPaise: number;
  /** What refunds of sessions taken off the plan could not send, because goodwill had used up the money. */
  removedShortPaise: number;
  /** A plan's sessions a platform problem voided and no refund paid by name; 0 for any other booking. */
  outageVoids: number;
  /** Who else pays for a mentorship's extra sessions; absent when its payment is the whole price. */
  payers: PlanPayers | undefined;
  /** A plan's sessions the expert confirmedly missed and no refund paid by name; 0 for any other booking. */
  expertAbsentVoids: number;
  /** Every session of the plan the cancel prices in full: each outage, and each the expert missed. */
  fullPriceVoidIds: string[];
  /**
   * Slots of ANY status on the booking. Zero means no session was ever
   * scheduled, which is a different fact from "every session is terminal" —
   * and the two must not be conflated, because only the former means the
   * expert never held time for this buyer.
   */
  slotsTotal: number;
  /** Slots of any status that were ever confirmed (not an unpaid tentative hold). */
  confirmedSlotsTotal: number;
  /** Where the booking stands against the clock; the cancel doors refuse unless BEFORE. */
  windowState: SessionWindowState;
  /**
   * Voided sessions a consultation's cancel refunds in full and settles: not settled, any negative
   * verdict on them confirmed, no make-up placed. Empty for a plan, whose voids settle with it.
   */
  unsettledVoidIds: string[];
};

/** Identifies a booking: the parent request/event, or a lone appointment. */
export type BookingRef = {
  /** Only used when no parent link is given (trials, unlinked appointments). */
  appointmentId?: string;
  consultationId?: string | null;
  mentorshipId?: string | null;
  classId?: string | null;
  webinarId?: string | null;
};

/**
 * The ONE Appointment row of the booking `ref` names. #1554 — a purchase is a
 * single wrapper and every event FK on it is unique, so an id and a parent
 * link identify the same row; the id wins when the caller already has it.
 */
export function bookingAppointmentFilter(
  ref: BookingRef,
): Prisma.AppointmentWhereInput {
  if (ref.appointmentId) return { id: ref.appointmentId };
  if (ref.mentorshipId) return { mentorshipId: ref.mentorshipId };
  if (ref.classId) return { classId: ref.classId };
  if (ref.consultationId) return { consultationId: ref.consultationId };
  if (ref.webinarId) return { webinarId: ref.webinarId };
  throw new Error("bookingAppointmentFilter: no booking identifier given");
}

/** The notice a never-replaced released session counts as: past every policy tier. */
const NEVER_REPLACED_NOTICE_HOURS = 24 * 365;

export async function resolveBookingRefundContext(
  ref: BookingRef,
  /**
   * Restrict the payment lookup to one buyer. Required for group events, where
   * every attendee's Payment hangs off the same appointment; omit it for 1:1
   * bookings, which have exactly one payer.
   */
  payerUserId?: string,
  /**
   * #1695 — the cancel route reads this INSIDE its appointment lock and
   * transaction, so a reschedule or capture landing between the quote and the
   * cancel cannot change the tier underneath it. A global-client read inside a
   * transaction deadlocks on the single-connection pool (#1435), so the
   * caller's client is threaded through.
   */
  db: Db | Tx = prisma,
): Promise<BookingRefundContext> {
  const row = await db.appointment.findFirst({
    // #1554 — one wrapper per booking: this is the row checkout created, so
    // it carries the payment and the frozen terms.
    where: { ...bookingAppointmentFilter(ref), deletedAt: null },
    // The refund quote's inputs in one joined statement; "query" loads each
    // relation separately. The selected columns and their values are unchanged.
    relationLoadStrategy: "join",
    select: {
      id: true,
      cancellationPolicy: POLICY_TERMS_INCLUDE,
      payments: {
        where: {
          // #1161 — no amount floor: a fully-credit-funded payment (amount 0,
          // free_ intent) must surface here or the cancel route's credit-
          // restoration branch can never fire (it was dead code behind this
          // filter — caught by the #1180 preview work).
          ...LIVE_SUCCEEDED_PAYMENT_WHERE,
          ...(payerUserId ? { userId: payerUserId } : {}),
        },
        select: {
          id: true,
          amountPaise: true,
          // #1161 — free_ detection: a fully-credit-funded payment refunds as
          // credit restoration, which the amount-based tier math cannot see.
          paymentIntent: true,
          organizationId: true,
          originalAmountPaise: true,
          goodwillCoveredPaise: true,
          refunds: {
            select: { amountPaise: true, status: true, purpose: true },
          },
          disputes: REFUNDABLE_BALANCE_SELECT.disputes,
        },
        orderBy: { createdAt: "asc" },
      },
      // #1766 — the unused-session quote measures against the plan.
      mentorship: {
        select: {
          sessionsTotal: true,
          sessionsRefunded: true,
          mentorshipPlan: { select: { totalSessions: true } },
        },
      },
      occurrences: {
        // #1554 — every attendee of a class shares the appointment's
        // occurrences, so there is no per-payer subset to scope to; the payer
        // filter lives on the payment lookup above.
        where: { deletedAt: null },
        select: {
          id: true,
          startsAt: true,
          endsAt: true,
          ordinal: true,
          completionStatus: true,
          isTentative: true,
          outcome: true,
          outcomeConfirmedAt: true,
          seatsSettledAt: true,
        },
      },
    },
  });

  const payments = await atSessionPrice(db, row?.payments ?? []);
  const payment = payments[0];
  // More than one SUCCEEDED payment for one PAYER should be unreachable:
  // `@@unique([userId, appointmentId])` means one row per payer per
  // appointment, and the CHARGE_MEMBER overage side-charge is deliberately
  // created with `appointmentId: null` to avoid exactly that clash
  // (overage-settlement.ts). Which is precisely why this must not stay silent
  // — if it ever fires, the model has changed under us and a buyer is being
  // refunded less than they paid. #1554 — a class or webinar wrapper carries
  // one Payment per attendee, so the alarm is only meaningful once the lookup
  // is scoped to a payer (or the booking has exactly one: the 1:1 types).
  const singlePayer = !!payerUserId || (!ref.classId && !ref.webinarId);
  if (singlePayer && payments.length > 1) {
    // On the caller's client and awaited: inside a transaction a global-client
    // insert queues behind it on a one-connection pool, and a detached one outlives the commit.
    await recordSystemErrorSafe({
      db,
      organizationId: null,
      category: "PAYMENT",
      summary:
        `Booking carries ${payments.length} refundable payments; only the ` +
        `oldest is being refunded, so the buyer may be owed more`,
      err: new Error("MULTIPLE_REFUNDABLE_PAYMENTS"),
      context: { ref, payerUserId, paymentIds: payments.map((p) => p.id) },
    });
  }
  const paidPayment = payment
    ? {
        id: payment.id,
        paidByMember: payment.paidByMember ?? null,
        amountPaise: Number(payment.amountPaise),
        paymentIntent: payment.paymentIntent,
        listPricePaise: Number(payment.originalAmountPaise),
        refundablePaise: refundableBalancePaise(
          Number(payment.amountPaise),
          payment,
        ),
        goodwillPaise: goodwillRoomPaise({
          goodwillCoveredPaise: Number(payment.goodwillCoveredPaise),
          refunds: payment.refunds,
        }),
      }
    : null;

  // The terms that bind are the ones stamped on the row the buyer paid for; a
  // booking with none reads as the platform ladder, which is what it was sold
  // under.
  const policy = termsFromPolicyRow(row?.cancellationPolicy ?? null);

  const nowMs = Date.now();
  const slots = row?.occurrences ?? [];
  const ended = (s: (typeof slots)[number]) =>
    !!row?.mentorship &&
    s.completionStatus === "SCHEDULED" &&
    !s.isTentative &&
    isDelivered(s, new Date(nowMs));
  const openVoids = row?.mentorship
    ? slots.filter(
        (s) =>
          s.completionStatus === "VOIDED" &&
          s.seatsSettledAt === null &&
          !isSettleableVoidVerdict(s),
      )
    : [];
  const awaitingVerdict = [...slots.filter(ended), ...openVoids];
  // Parked for a person: counted as completed already, so it is only named as waiting.
  const parkedIds =
    row?.mentorship && slots.some((s) => s.completionStatus === "UNVERIFIED")
      ? [...(await parkedSessionIds(db, [row.id]))]
      : [];
  const liveSlots = slots
    .filter(
      (s) =>
        (LIVE_SLOT_STATUSES as readonly string[]).includes(
          s.completionStatus,
        ) && !ended(s),
    )
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());

  // A session that already ended but is not swept yet is not outstanding.
  const outstanding = liveSlots.filter(
    (s) => s.completionStatus === "RESCHEDULED" || s.endsAt.getTime() > nowMs,
  );
  // The notice the client gave when they released a session caps its notice.
  const floors =
    row && outstanding.length > 0
      ? await learnerReleaseNoticeFloors(db, row.id)
      : new Map<number, number>();
  // A released session whose time has passed was never given a new one: it
  // counts as full notice, unless the client released it themselves.
  const neverReplaced = (s: (typeof liveSlots)[number]) =>
    s.completionStatus === "RESCHEDULED" && s.startsAt.getTime() <= nowMs;
  const noticeHoursOf = (s: (typeof liveSlots)[number]) => {
    const raw = neverReplaced(s)
      ? NEVER_REPLACED_NOTICE_HOURS
      : (s.startsAt.getTime() - nowMs) / 3_600_000;
    const floor = floors.get(s.ordinal);
    return floor === undefined ? raw : Math.min(raw, floor);
  };
  // The booking's notice is the shortest effective notice among its
  // outstanding sessions; null with none left (the cancel door refuses
  // through cancelWindowState before it ever quotes).
  const hoursUntilNextSession =
    outstanding.length > 0
      ? Math.min(...outstanding.map((s) => noticeHoursOf(s)))
      : null;

  // One entry per session a plan cancel prices on the calendar: a confirmed
  // session, or one released for a move (an unconfirmed SCHEDULED row is an
  // unpaid hold, not an entitlement). A released or learner-moved session's
  // notice is its effective one; every other session's is to its own start.
  const scheduledStarts: ScheduledStart[] = slots
    .filter((s) =>
      s.completionStatus === "SCHEDULED"
        ? !s.isTentative && !ended(s)
        : s.completionStatus === "RESCHEDULED",
    )
    .map((s) => ({
      sessionId: s.id,
      startsAt: neverReplaced(s)
        ? nowMs + NEVER_REPLACED_NOTICE_HOURS * 3_600_000
        : s.startsAt.getTime(),
      noticeAt:
        s.completionStatus === "RESCHEDULED" || floors.has(s.ordinal)
          ? nowMs + noticeHoursOf(s) * 3_600_000
          : s.startsAt.getTime(),
    }))
    .sort((a, b) => a.noticeAt - b.noticeAt);

  const sessionsCompleted =
    slots.filter(isCompletedOccurrence).length + awaitingVerdict.length;
  const alreadyRefundedPaise =
    row?.mentorship && payment
      ? await readPlanAdvancesPaise(db, payment.id)
      : 0;
  const payers =
    row?.mentorship && payment?.organizationId
      ? await quotePayers(db, payment.id)
      : undefined;
  const sessionsTotal = row?.mentorship
    ? sessionsTotalOf(row.mentorship)
    : null;
  const sessionsRefunded = row?.mentorship?.sessionsRefunded ?? 0;
  // A session taken off the plan was refunded short when goodwill had used up the money; with money left, support chose the amount.
  const removedShortPaise =
    payment &&
    paidPayment?.goodwillPaise &&
    paidPayment.refundablePaise === 0 &&
    sessionsRefunded > 0
      ? Math.max(
          0,
          sessionShareOf(
            payers?.salePaise ?? Number(payment.amountPaise),
            sessionsRefunded,
            sessionsTotal ?? 0,
          ) +
            payersShare(payers?.charges ?? [], []).settledPaise -
            (await readRemovedSessionsPaise(db, payment.id)) -
            Number(payment.goodwillCoveredPaise),
        )
      : 0;
  // Sessions a support refund removed are not unscheduled entitlement.
  const schedulable =
    sessionsTotal === null ? null : sessionsTotal - sessionsRefunded;
  const windowState = cancelWindowState(slots, new Date(nowMs), {
    hasUnscheduledEntitlement:
      schedulable !== null &&
      // A void still waiting for its confirmation may yet be owed, so the plan is not delivered.
      schedulable -
        (sessionsCompleted - openVoids.length) -
        scheduledStarts.length >
        0,
  });

  // The day-14 sweep's own reading of a void: made up by a live session in its place, else owed.
  const madeUpOrdinals = new Set(
    slots
      .filter((s) => MAKE_UP_STATUSES.has(s.completionStatus))
      .map((s) => s.ordinal),
  );
  const idsOf = (is: (s: (typeof slots)[number]) => boolean) =>
    row?.mentorship ? slots.filter(is).map((s) => s.id) : [];
  const outageVoidIds = idsOf(isOutageVoid);
  const absentVoidIds = idsOf(isExpertAbsentVoid);
  const fullPriceVoidIds = [...outageVoidIds, ...absentVoidIds];
  // With nothing taken off the plan, no refund paid one of them by name.
  const refundedByName =
    payment && sessionsRefunded > 0
      ? await outagesRefundedByName(db, payment.id, fullPriceVoidIds)
      : new Set<string>();
  const notByName = (ids: string[]) =>
    ids.filter((id) => !refundedByName.has(id)).length;
  const unsettledVoidIds = row?.mentorship
    ? []
    : slots
        .filter(
          (s) =>
            s.completionStatus === "VOIDED" &&
            s.seatsSettledAt === null &&
            isSettleableVoidVerdict(s) &&
            !madeUpOrdinals.has(s.ordinal),
        )
        .map((s) => s.id);

  return {
    paidPayment,
    policy,
    hoursUntilNextSession,
    sessionsCompleted,
    awaitingVerdictIds: [...awaitingVerdict.map((s) => s.id), ...parkedIds],
    sessionsRemaining: liveSlots.length,
    slotsTotal: slots.length,
    confirmedSlotsTotal: slots.filter((s) => !s.isTentative).length,
    sessionsTotal,
    sessionsRefunded,
    scheduledStarts,
    quotedAtMs: nowMs,
    alreadyRefundedPaise,
    payers,
    removedShortPaise,
    outageVoids: notByName(outageVoidIds),
    expertAbsentVoids: notByName(absentVoidIds),
    fullPriceVoidIds,
    windowState,
    unsettledVoidIds,
  };
}

/**
 * The clock state of a group event (or any booking with no refund context),
 * read on the caller's client so the cancel transaction sees its own snapshot.
 * A session lasts until its room ends, the host's extension included, and a
 * class that still owes a session with no time is not delivered yet.
 */
export async function readCancelWindowState(
  db: Db | Tx,
  { appointmentId, classId }: { appointmentId: string; classId: string | null },
  now: Date = new Date(),
): Promise<SessionWindowState> {
  const occurrences = await db.appointmentOccurrence.findMany({
    where: { appointmentId, deletedAt: null },
    relationLoadStrategy: "join",
    select: {
      ordinal: true,
      startsAt: true,
      endsAt: true,
      completionStatus: true,
      isTentative: true,
      seatsSettledAt: true,
      hostCancelledAt: true,
      voidedAt: true,
      meeting: { select: { extendedSeconds: true } },
    },
  });
  const state = cancelWindowState(
    occurrences.map((o) => ({
      ...o,
      endsAt: resolveRoomEndsAt(o.endsAt, o.meeting?.extendedSeconds ?? 0),
    })),
    now,
  );
  if (state !== "DELIVERED" || !classId) return state;
  return (await classOwesUntimedSession(db, classId, occurrences, now))
    ? "BEFORE"
    : state;
}

/**
 * Per session (its ordinal), the shortest notice the learner side gave when
 * it moved it, read from the release records on its reschedule requests: the
 * original start against the instant of the release.
 */
async function learnerReleaseNoticeFloors(
  db: Db | Tx,
  appointmentId: string,
): Promise<Map<number, number>> {
  const releases = await countedReleases(db, {
    appointmentId,
    initiatorRole: "LEARNER",
  });
  const floors = new Map<number, number>();
  for (const release of releases) {
    for (const session of release.sessions) {
      const hours =
        (new Date(session.startsAt).getTime() - release.createdAt.getTime()) /
        3_600_000;
      if (hours < 0) continue;
      const known = floors.get(session.ordinal);
      floors.set(
        session.ordinal,
        known === undefined ? hours : Math.min(known, hours),
      );
    }
  }
  return floors;
}
