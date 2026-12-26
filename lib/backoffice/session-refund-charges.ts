/**
 * What a back-office decision on one session can refund, per payment, for the staff refund limits: the refund it sends
 * at once, or the one a later job sends when no make-up comes or the plan ends. Each figure is the settling job's own
 * price (`settle-cancelled-sessions.ts`, the no-show claim, the released-seat share). What the job leaves for a person
 * is not a refund here, and a session whose refund an earlier decision already started adds nothing. Read only.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import {
  isCompletedOccurrence,
  sessionShareOf,
  sessionsTotalOf,
} from "@/lib/booking/entitlement";
import {
  isLiveSession,
  isSettleableVoidVerdict,
  missedAt,
} from "@/lib/booking/misses";
import { lateNoShowRefundPaise } from "@/lib/booking/plan-late-no-show-refund";
import { releasedSeatsOwed } from "@/lib/booking/released-seat-outage";
import {
  missedSessionClaim,
  PAID_SEAT_PAYMENT_WHERE,
  seatsOfPayments,
  sessionRefundSpent,
} from "@/lib/booking/seat-session";
import { occurrenceRefundKey } from "@/lib/booking/seat-session-refund";
import {
  keyBase,
  readReturnedByEarlyEnd,
  sessionOutstandingPaise,
} from "@/lib/booking/session-number-refunds";
import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import { wholeReturnPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  owedBalancePaise,
  REFUNDABLE_BALANCE_SELECT,
} from "@/lib/payments/refundable-balance";
import {
  committedSupportPaiseByPayment,
  type RefundCharge,
} from "@/lib/support/money-policy";
import { canRefundSession, type SessionDecision } from "./void-word";

const SESSION_SELECT = {
  id: true,
  appointmentId: true,
  ordinal: true,
  startsAt: true,
  completionStatus: true,
  outcome: true,
  outcomeConfirmedAt: true,
  voidedAt: true,
  hostCancelledAt: true,
  seatsSettledAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;
type SessionRow = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof SESSION_SELECT;
}>;

const BOOKING_SELECT = {
  classId: true,
  webinarId: true,
  consultationId: true,
  mentorshipId: true,
  class: { select: { status: true } },
  webinar: { select: { status: true } },
  consultation: { select: { status: true } },
  mentorship: {
    select: {
      status: true,
      sessionsTotal: true,
      mentorshipPlan: { select: { totalSessions: true } },
    },
  },
} satisfies Prisma.AppointmentSelect;
type Booking = Prisma.AppointmentGetPayload<{ select: typeof BOOKING_SELECT }>;

const PAYMENT_SELECT = {
  id: true,
  userId: true,
  createdAt: true,
  amountPaise: true,
  paymentIntent: true,
  refundOwedKey: true,
  refundOwedPaise: true,
  refunds: {
    where: { status: { notIn: ["FAILED", "CANCELLED"] } },
    select: {
      dedupeKey: true,
      amountPaise: true,
      metadata: true,
      status: true,
    },
  },
  disputes: REFUNDABLE_BALANCE_SELECT.disputes,
} satisfies Prisma.PaymentSelect;

const readPayments = (
  db: Tx,
  appointmentId: string,
  where: Prisma.PaymentWhereInput,
) =>
  db.payment.findMany({
    relationLoadStrategy: "join",
    where: {
      ...where,
      appointmentId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
    select: PAYMENT_SELECT,
  });

type PricedPayment = Awaited<ReturnType<typeof readPayments>>[number];

/** One payment's part of the decision, with what other sessions of the booking are already due back on it. */
interface Share {
  paymentId: string;
  /** What was paid: the charge and all that is unsent never send back more. */
  paidPaise: number;
  newPaise: number;
  /** Committed by earlier decisions and not sent yet. */
  unsentPaise: number;
}

const paidOn = (payment: PricedPayment) => ({
  paymentId: payment.id,
  paidPaise: payment.amountPaise,
});

/** An earlier decision already started this session's refund: a void that waits for no confirmation. */
const refundStarted = (session: SessionRow) =>
  session.completionStatus === "VOIDED" && isSettleableVoidVerdict(session);

/** The refund another door owes on the payment and has not sent; the decided session's own is priced as itself. */
function unsentMarkerPaise(payment: PricedPayment, sessionId: string): number {
  const key = payment.refundOwedKey;
  if (
    !key ||
    keyBase(key) === occurrenceRefundKey(sessionId, payment.id) ||
    payment.refunds.some(
      (r) => r.dedupeKey && keyBase(r.dedupeKey) === keyBase(key),
    )
  ) {
    return 0;
  }
  const balance = owedBalancePaise(payment.amountPaise, payment);
  return Math.min(Number(payment.refundOwedPaise ?? balance), balance);
}

/** Every live seat that held the session, at what the missed-session job would send it: a class session's share, else the balance. */
async function seatShares(
  db: Tx,
  session: SessionRow,
  isClass: boolean,
): Promise<Share[]> {
  const { appointmentId } = session;
  const sessions = await db.appointmentOccurrence.findMany({
    where: { appointmentId },
    select: { ...SESSION_SELECT, deletedAt: true },
  });
  const runs = (ordinal: number) =>
    sessions.some(
      (s) =>
        s.id !== session.id &&
        s.ordinal === ordinal &&
        !s.deletedAt &&
        isLiveSession(s),
    );
  if (runs(session.ordinal)) return [];
  const payments = await readPayments(
    db,
    appointmentId,
    PAID_SEAT_PAYMENT_WHERE,
  );
  const seats = await seatsOfPayments(db, appointmentId, payments);
  const returnedByEnd = isClass
    ? await readReturnedByEarlyEnd(db, appointmentId, payments, sessions)
    : () => false;
  // One refund per session number, whichever of its occurrences was missed.
  const otherMisses = new Map(
    sessions
      .filter(
        (s) =>
          s.ordinal !== session.ordinal &&
          !s.deletedAt &&
          !s.seatsSettledAt &&
          !!missedAt(s) &&
          (s.completionStatus === "CANCELLED" || refundStarted(s)) &&
          !runs(s.ordinal),
      )
      .map((s) => [s.ordinal, s]),
  );
  return payments.flatMap((payment) => {
    const seat = seats.get(payment.id);
    if (!seat) return [];
    const balance = owedBalancePaise(payment.amountPaise, payment);
    const shareOf = (missed: SessionRow, exceptKey?: string) => {
      if (
        missedSessionClaim({ ...missed, isClass }, seat, payment) !==
          "refund" ||
        sessionRefundSpent(
          payment.refunds,
          occurrenceRefundKey(missed.id, payment.id),
        ) ||
        returnedByEnd(payment.id, missed.ordinal)
      ) {
        return 0;
      }
      if (!isClass) return balance;
      const { ordinal } = missed;
      const outstanding = sessionOutstandingPaise({
        payment,
        sessionsSold: seat.sessionsSold,
        ordinal,
        carriers: sessions,
        exceptKey,
      });
      return Math.min(balance, outstanding);
    };
    return [
      {
        ...paidOn(payment),
        newPaise: shareOf(session, occurrenceRefundKey(session.id, payment.id)),
        unsentPaise:
          unsentMarkerPaise(payment, session.id) +
          [...otherMisses.values()].reduce((sum, s) => sum + shareOf(s), 0),
      },
    ];
  });
}

/** An expert absent from a consultation refunds the whole booking at once, unless its cancel already settled it. */
async function absentExpertShares(
  db: Tx,
  session: SessionRow,
): Promise<Share[]> {
  const alreadyRuled =
    session.outcome === "HOST_ABSENT" && session.outcomeConfirmedAt !== null;
  if (
    session.completionStatus === "VOIDED" &&
    (session.seatsSettledAt || alreadyRuled)
  ) {
    return [];
  }
  const shares: Share[] = [];
  for (const payment of await readPayments(db, session.appointmentId, {})) {
    shares.push({
      ...paidOn(payment),
      newPaise: await wholeReturnPaise(db, payment),
      unsentPaise: unsentMarkerPaise(payment, session.id),
    });
  }
  return shares;
}

/** Whether voiding this session of a plan can lead to its share going back: at the plan's end, or at once on a closed plan. */
function planOwesSession(
  session: SessionRow,
  decision: SessionDecision,
  status: string,
): boolean {
  if (session.completionStatus !== "VOIDED") return true;
  // A cancelled, expired or rejected plan's own refund paid its voids; a late outage still tops one up.
  if (status !== "APPROVED" && status !== "COMPLETED") {
    return decision === "PLATFORM_OUTAGE";
  }
  return !session.seatsSettledAt && !refundStarted(session);
}

/** One session's share of each payment of the plan. */
async function planShares(
  db: Tx,
  session: SessionRow,
  total: number,
): Promise<Share[]> {
  const others = await db.appointmentOccurrence.findMany({
    where: {
      appointmentId: session.appointmentId,
      id: { not: session.id },
      isTentative: false,
      deletedAt: null,
    },
    select: SESSION_SELECT,
  });
  const unsettled = others.filter((s) => !s.seatsSettledAt && refundStarted(s));
  const placed = others.filter(
    (s) => isLiveSession(s) || isCompletedOccurrence(s),
  );
  // A void whose session was placed again is owed nothing.
  const alsoOwed = Math.min(
    unsettled.length,
    Math.max(0, total - placed.length - 1),
  );
  const shares: Share[] = [];
  for (const payment of await readPayments(db, session.appointmentId, {})) {
    const credit = fundingRailForIntent(payment.paymentIntent) === "CREDITS";
    const worth = credit
      ? await wholeReturnPaise(db, payment)
      : payment.amountPaise;
    shares.push({
      ...paidOn(payment),
      newPaise: credit
        ? sessionShareOf(worth, 1, total)
        : lateNoShowRefundPaise(payment, session.id, total),
      unsentPaise:
        unsentMarkerPaise(payment, session.id) +
        sessionShareOf(worth, alsoOwed, total),
    });
  }
  return shares;
}

/** A class outage also owes each seat released after the session its share. */
async function releasedShares(
  db: Tx,
  session: SessionRow,
  decision: SessionDecision,
): Promise<Share[]> {
  if (decision !== "PLATFORM_OUTAGE") return [];
  const owed = await releasedSeatsOwed(db, session, { write: false });
  // The share is already net of what else is owed on the payment.
  return owed.map(({ paymentId, amountPaise }) => ({
    paymentId,
    paidPaise: amountPaise,
    newPaise: amountPaise,
    unsentPaise: 0,
  }));
}

async function sharesOf(
  db: Tx,
  session: SessionRow,
  booking: Booking,
  decision: SessionDecision,
): Promise<Share[]> {
  const { mentorship } = booking;
  if (mentorship) {
    return planOwesSession(session, decision, mentorship.status)
      ? planShares(db, session, sessionsTotalOf(mentorship))
      : [];
  }
  const isClass = booking.classId !== null;
  const parent = booking.class ?? booking.webinar ?? booking.consultation;
  // A trial's refund is a person's to decide.
  if (!parent) return [];
  const released = isClass ? await releasedShares(db, session, decision) : [];
  // A cancelled booking's cancel settled its live seats.
  if (parent.status === "CANCELLED") return released;
  if (booking.consultation && decision === "HOST_ABSENT") {
    return absentExpertShares(db, session);
  }
  if (session.seatsSettledAt || refundStarted(session)) return released;
  return [...(await seatShares(db, session, isClass)), ...released];
}

/** The charges the staff limits judge for `decision` on the session; none for a session that does not exist. */
export async function sessionRefundCharges(
  db: Tx,
  occurrenceId: string,
  decision: SessionDecision,
): Promise<RefundCharge[]> {
  if (!canRefundSession(decision)) return [];
  const row = await db.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    relationLoadStrategy: "join",
    select: { ...SESSION_SELECT, appointment: { select: BOOKING_SELECT } },
  });
  if (!row) return [];
  const { appointment, ...session } = row;
  const shares = (await sharesOf(db, session, appointment, decision)).filter(
    (share) => share.newPaise > 0,
  );
  const committed = await committedSupportPaiseByPayment(
    db,
    shares.map((share) => share.paymentId),
  );
  return shares.map(({ paymentId, paidPaise, newPaise, unsentPaise }) => {
    const returned = committed.get(paymentId) ?? 0;
    const room = Math.max(0, paidPaise - returned - newPaise);
    return {
      paymentId,
      newPaise,
      priorPaise: returned + Math.min(unsentPaise, room),
    };
  });
}
