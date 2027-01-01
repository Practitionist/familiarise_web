/**
 * What session decisions commit on a booking's payments, for the staff refund limits. `sessionRefundCharges` prices one
 * decision: the refund it sends at once, or the one a later job sends when no make-up comes or the plan ends.
 * `readCommittedRefunds` is every staff door's one reading of what a payment already gave back or still owes.
 * Each figure is the settling job's own price (`settle-cancelled-sessions.ts`, the no-show claim, the released-seat
 * share). What a job leaves for a person is not a refund here. Read only.
 */
import {
  type MemberReturn,
  planPricing,
  type PlanPricing,
} from "@/lib/payments/billing/plan-payers-read";
import {
  atSessionPrice,
  type MemberPart,
  type PaidByMember,
} from "@/lib/payments/billing/paid-by-member";
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import {
  isCompletedOccurrence,
  sessionsTotalOf,
} from "@/lib/booking/entitlement";
import {
  isLiveSession,
  missedAt,
  isSettleableVoidVerdict,
} from "@/lib/booking/misses";
import {
  lateNoShowRefundPaise,
  lateSessionShare,
} from "@/lib/booking/plan-late-no-show-refund";
import { lateOutageRefunds } from "@/lib/booking/late-outage";
import { isOwedInFull, readPlanClose } from "@/lib/booking/plan-cancel-quote";
import { releasedSeatsOwed } from "@/lib/booking/released-seat-outage";
import {
  missedSessionClaim,
  seatsOfPayments,
  sessionRefundSpent,
} from "@/lib/booking/seat-session";
import { occurrenceRefundKey } from "@/lib/booking/seat-session-refund";
import {
  keyBase,
  readReturnedByEarlyEnd,
  sessionOutstandingPaise,
} from "@/lib/booking/session-number-refunds";
import { goodwillRoomPaise } from "@/lib/booking/plan-advances";
import {
  paymentsWithPaidCharges,
  quoteMemberShares,
} from "@/lib/payments/billing/member-charge-return";
import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import { correctedPayPaise } from "@/lib/payments/operations/corrected-fault";
import { wholeReturnPaise } from "@/lib/payments/operations/credit-plan-return";
import { isPlatforms } from "@/lib/payments/operations/platform-miss";
import {
  owedBalancePaise,
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import {
  committedSupportPaiseByPayment,
  unsentSupportPaiseByPayment,
  type RefundCharge,
} from "@/lib/support/money-policy";
import { planEndMarker } from "@/scripts/appointments/settle-cancelled-sessions";
import { canRefundSession, type SessionDecision } from "./void-word";

const SESSION_SELECT = {
  id: true,
  appointmentId: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  outcome: true,
  outcomeConfirmedAt: true,
  voidedAt: true,
  hostCancelledAt: true,
  seatsSettledAt: true,
  deletedAt: true,
  isTentative: true,
} satisfies Prisma.AppointmentOccurrenceSelect;
type SessionRow = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof SESSION_SELECT;
}>;

const PAYMENT_SELECT = {
  id: true,
  userId: true,
  organizationId: true,
  createdAt: true,
  amountPaise: true,
  paymentIntent: true,
  goodwillCoveredPaise: true,
  refundOwedKey: true,
  refundOwedPaise: true,
  refunds: {
    where: { status: { notIn: ["FAILED", "CANCELLED"] } },
    select: {
      dedupeKey: true,
      amountPaise: true,
      metadata: true,
      status: true,
      purpose: true,
    },
  },
  disputes: REFUNDABLE_BALANCE_SELECT.disputes,
} satisfies Prisma.PaymentSelect;

/** One booking as the settling jobs price it. */
async function readBookingMoney(db: Tx, appointmentId: string) {
  const booking = await db.appointment.findUniqueOrThrow({
    where: { id: appointmentId },
    relationLoadStrategy: "join",
    select: {
      classId: true,
      class: { select: { status: true } },
      webinar: { select: { status: true } },
      consultation: { select: { status: true } },
      trial: { select: { id: true } },
      mentorship: {
        select: {
          id: true,
          status: true,
          sessionsTotal: true,
          mentorshipPlan: { select: { totalSessions: true } },
        },
      },
    },
  });
  const orders = await db.payment.findMany({
    relationLoadStrategy: "join",
    where: { appointmentId, paymentStatus: "SUCCEEDED", deletedAt: null },
    select: PAYMENT_SELECT,
  });
  const payments = await atSessionPrice(db, orders);
  const sessions = await db.appointmentOccurrence.findMany({
    where: { appointmentId },
    select: SESSION_SELECT,
  });
  const isClass = booking.classId !== null;
  return {
    ...booking,
    /** The class, webinar or consultation; none for a plan or a trial. */
    parent: booking.class ?? booking.webinar ?? booking.consultation,
    isClass,
    payments,
    sessions,
    withPaidCharges: await paymentsWithPaidCharges(db, payments),
    seats: await seatsOfPayments(db, appointmentId, payments),
    returnedByEnd: isClass
      ? await readReturnedByEarlyEnd(db, appointmentId, payments, sessions)
      : () => false,
  };
}
type BookingMoney = Awaited<ReturnType<typeof readBookingMoney>>;
type PricedPayment = BookingMoney["payments"][number];

/** An earlier decision already started this session's refund: a void that waits for no confirmation. */
const refundStarted = (session: SessionRow) =>
  session.completionStatus === "VOIDED" && isSettleableVoidVerdict(session);

const isCredit = (payment: PricedPayment) =>
  fundingRailForIntent(payment.paymentIntent) === "CREDITS";

/** The payment's owed refund that no door has sent; one under `exceptKey` is the asking decision's own. */
function unsentMarkerPaise(payment: PricedPayment, exceptKey?: string): number {
  const key = payment.refundOwedKey;
  if (
    !key ||
    keyBase(key) === exceptKey ||
    payment.refunds.some(
      (r) => r.dedupeKey && keyBase(r.dedupeKey) === keyBase(key),
    )
  ) {
    return 0;
  }
  const balance = owedBalancePaise(payment.amountPaise, payment);
  return Math.min(Number(payment.refundOwedPaise ?? balance), balance);
}

/** Whether another occurrence runs, or ran, this session's number: then nobody is refunded for it. */
const isMadeUp = (money: BookingMoney, session: SessionRow) =>
  money.sessions.some(
    (s) =>
      s.id !== session.id &&
      s.ordinal === session.ordinal &&
      !s.deletedAt &&
      isLiveSession(s),
  );

/** What the missed-session job would send this payment's live seat for `missed`: a class session's share, else the balance. */
function missedSessionPaise(
  money: BookingMoney,
  payment: PricedPayment,
  missed: SessionRow,
  exceptKey?: string,
): number {
  const { isClass } = money;
  const seat = money.seats.get(payment.id);
  if (
    !seat ||
    isMadeUp(money, missed) ||
    missedSessionClaim({ ...missed, isClass }, seat, payment) !== "refund" ||
    sessionRefundSpent(
      payment.refunds,
      occurrenceRefundKey(missed.id, payment.id),
    ) ||
    money.returnedByEnd(payment.id, missed.ordinal)
  ) {
    return 0;
  }
  const balance = owedBalancePaise(payment.amountPaise, payment);
  if (!isClass) return balance;
  const outstanding = sessionOutstandingPaise({
    payment,
    sessionsSold: seat.sessionsSold,
    ordinal: missed.ordinal,
    carriers: money.sessions,
    exceptKey,
  });
  return Math.min(balance, outstanding);
}

/** The plan's voids whose sessions were never placed again, and how many others stand, both leaving out `except`. */
function planCounts(money: BookingMoney, total: number, except?: SessionRow) {
  const others = money.sessions.filter(
    (s) => s.id !== except?.id && !s.isTentative && !s.deletedAt,
  );
  const standing = others.filter(
    (s) => isLiveSession(s) || isCompletedOccurrence(s),
  ).length;
  const voids = others.filter(
    (s) => !s.seatsSettledAt && refundStarted(s),
  ).length;
  const unplaced = Math.max(0, total - standing - (except ? 1 : 0));
  return { standing, voids: Math.min(voids, unplaced) };
}

/** The money the plan's end sends for `voids` lost sessions, by the job's own netting; 0 on a plan paid in credit. */
function planEndPaise(
  planId: string,
  payment: PricedPayment,
  voids: number,
  total: number,
  { salePaise, lostAtEnd }: PlanPricing,
  lostId?: string,
): number {
  return (
    planEndMarker(planId, payment, voids, total, {
      salePaise,
      adjustPaise: lostAtEnd(voids, lostId).adjustPaise,
    })?.amountPaise ?? 0
  );
}

const NO_MEMBER = { missed: [], owed: [] };
type Unsent = Pick<CommittedRefund, "missedPaise" | "owedPaise" | "member">;

/**
 * What a refund of `paise` on a booking's payment gives back beside it, on each payment a member made for a session past
 * the limit: all of it when nothing of the booking is left, else the same share. A mentorship gives back sessions, not
 * shares, so its doors price those themselves; goodwill for part of a booking gives back none.
 */
async function memberReturnsBeside(
  db: Tx,
  payment: PricedPayment,
  paise: number,
  opts: { isPlan: boolean; isGoodwill?: boolean },
): Promise<MemberReturn[]> {
  return (await memberPartBeside(db, payment, paise, opts)).returns;
}

const NOTHING_BESIDE: MemberPart = {
  refundPaise: 0,
  cancelledPaise: 0,
  returns: [],
};

/** {@link memberReturnsBeside} with what a member who has not paid is no longer asked. */
async function memberPartBeside(
  db: Tx,
  payment: PricedPayment,
  paise: number,
  { isPlan, isGoodwill = false }: { isPlan: boolean; isGoodwill?: boolean },
): Promise<MemberPart> {
  if (paise <= 0) return NOTHING_BESIDE;
  const left = refundableBalancePaise(payment.amountPaise, payment);
  const beforePaise = left + goodwillRoomPaise(payment);
  const returnsAll = paise >= left;
  if (!returnsAll && (isPlan || isGoodwill)) return NOTHING_BESIDE;
  return quoteMemberShares(db, payment.id, {
    beforePaise,
    afterPaise: returnsAll ? 0 : beforePaise - paise,
  });
}

/** A payment as a refund by hand reads it, and whether it is a mentorship's. */
async function refundedByHand(db: Tx, paymentId: string) {
  const row = await db.payment.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: paymentId },
    select: {
      ...PAYMENT_SELECT,
      appointment: { select: { mentorshipId: true } },
    },
  });
  const [{ appointment, ...payment }] = await atSessionPrice(db, [row]);
  return { payment, isPlan: !!appointment?.mentorshipId };
}

/** What an amount a person refunds also gives a member, on their own payments; nothing beside where that payment is the refund. */
export async function quoteBesideRefund(
  db: Tx,
  paymentId: string,
  refund: { paise: number; isGoodwill: boolean },
): Promise<{ memberRefundPaise: number; memberCancelledPaise: number }> {
  const { payment, isPlan } = await refundedByHand(db, paymentId);
  const { refundPaise, cancelledPaise } = payment.paidByMember
    ? NOTHING_BESIDE
    : await memberPartBeside(db, payment, refund.paise, {
        isPlan,
        isGoodwill: refund.isGoodwill,
      });
  return {
    memberRefundPaise: refundPaise,
    memberCancelledPaise: cancelledPaise,
  };
}

/** What earlier decisions committed on one payment and no job has sent, leaving out the session being decided. */
async function unsentOn(
  db: Tx,
  money: BookingMoney,
  payment: PricedPayment,
  except?: SessionRow,
): Promise<Unsent> {
  const markerPaise = unsentMarkerPaise(
    payment,
    except && occurrenceRefundKey(except.id, payment.id),
  );
  const { mentorship, parent } = money;
  const beside = async (paise: number) =>
    money.withPaidCharges.has(payment.id)
      ? memberReturnsBeside(db, payment, paise, { isPlan: false })
      : [];
  if (mentorship) {
    const runs =
      mentorship.status === "APPROVED" || mentorship.status === "COMPLETED";
    const total = sessionsTotalOf(mentorship);
    const { standing, voids } = planCounts(money, total, except);
    if (!runs || voids === 0) {
      return { missedPaise: 0, owedPaise: markerPaise, member: NO_MEMBER };
    }
    const creditPaise =
      isCredit(payment) && standing === 0 && !except
        ? await wholeReturnPaise(db, payment)
        : 0;
    const pricing = await planPricing(db, payment);
    return {
      missedPaise: 0,
      owedPaise:
        markerPaise +
        creditPaise +
        planEndPaise(mentorship.id, payment, voids, total, pricing),
      member: {
        missed: [],
        owed: pricing.memberReturns(
          pricing.lostAtEnd(voids, except?.id).memberParts,
        ),
      },
    };
  }
  const owed = await beside(markerPaise);
  if (!parent || parent.status === "CANCELLED") {
    return {
      missedPaise: 0,
      owedPaise: markerPaise,
      member: { missed: [], owed },
    };
  }
  // One refund per session number, whichever of its occurrences was missed.
  const misses = new Map(
    money.sessions
      .filter(
        (s) =>
          s.ordinal !== except?.ordinal &&
          !s.deletedAt &&
          !s.seatsSettledAt &&
          missedAt(s) !== null &&
          (s.completionStatus === "CANCELLED" || refundStarted(s)),
      )
      .map((s) => [s.ordinal, s]),
  );
  const missedPaise = [...misses.values()].reduce(
    (sum, s) => sum + missedSessionPaise(money, payment, s),
    0,
  );
  return {
    missedPaise,
    owedPaise: markerPaise,
    member: { missed: await beside(missedPaise), owed },
  };
}

const memberPaymentOf = ({ charges }: PaidByMember): string | null =>
  charges.find((charge) => charge.paid)?.paid?.paymentId ?? null;

/** What one payment already gave back or still owes, whoever decided it. */
export interface CommittedRefund {
  paidPaise: number;
  /** Live refunds and approved support remedies. */
  returnedPaise: number;
  /** Shares of missed sessions the 14-day job still sends. */
  missedPaise: number;
  /** An owed refund or a plan's end share, which a later refund towards the booking pays first. */
  owedPaise: number;
  /** What those two give back beside them on a member's own payments for sessions past the limit. */
  member: { missed: MemberReturn[]; owed: MemberReturn[] };
  /** A member paid for a session past the limit here, so a refund can give money back beside it. */
  hasPaidCharges: boolean;
  /** The member pays all of it: a door's refund is of the session's price, and only the member's payment is judged. */
  paidByMember: {
    paymentId: string | null;
    /** Approved support remedies on the booking whose money is not on the member's payment yet. */
    approvedPaise: number;
  } | null;
}

/** Unsent money is read first, so a refund a job sends meanwhile is counted twice for a moment, never missed. */
async function committedOn(
  db: Tx,
  money: BookingMoney,
  opts: { except?: SessionRow; excludeRecommendationId?: string } = {},
): Promise<Map<string, CommittedRefund>> {
  const { payments } = money;
  const unsent: Awaited<ReturnType<typeof unsentOn>>[] = [];
  for (const payment of payments) {
    unsent.push(await unsentOn(db, money, payment, opts.except));
  }
  const returned = await committedSupportPaiseByPayment(
    db,
    payments.map((p) => p.id),
    opts,
  );
  const unsentRemedies = await unsentSupportPaiseByPayment(
    db,
    payments.flatMap((p) => (p.paidByMember ? [p.id] : [])),
    opts,
  );
  return new Map(
    payments.map((payment, i) => [
      payment.id,
      {
        ...unsent[i],
        paidPaise: payment.amountPaise,
        returnedPaise: returned.get(payment.id) ?? 0,
        hasPaidCharges: money.withPaidCharges.has(payment.id),
        paidByMember: payment.paidByMember
          ? {
              paymentId: memberPaymentOf(payment.paidByMember),
              approvedPaise: unsentRemedies.get(payment.id) ?? 0,
            }
          : null,
      },
    ]),
  );
}

/**
 * The one reading of what is committed on a payment, for every door a STAFF limit judges. A payment on no booking, a
 * member's for an extra session too, has only its refunds, its remedies and what it still owes.
 */
export async function readCommittedRefunds(
  db: Tx,
  paymentId: string,
  opts: { excludeRecommendationId?: string } = {},
): Promise<CommittedRefund> {
  const payment = await db.payment.findUnique({
    relationLoadStrategy: "join",
    where: { id: paymentId },
    select: { ...PAYMENT_SELECT, appointmentId: true },
  });
  const onBooking = payment?.appointmentId
    ? (
        await committedOn(
          db,
          await readBookingMoney(db, payment.appointmentId),
          opts,
        )
      ).get(paymentId)
    : undefined;
  if (onBooking) return onBooking;
  const returned = await committedSupportPaiseByPayment(db, [paymentId], opts);
  return {
    paidPaise: payment?.amountPaise ?? 0,
    returnedPaise: returned.get(paymentId) ?? 0,
    missedPaise: 0,
    owedPaise: payment ? unsentMarkerPaise(payment) : 0,
    member: NO_MEMBER,
    hasPaidCharges: false,
    paidByMember: null,
  };
}

/** {@link readCommittedRefunds} for every payment of one booking. */
export const readBookingCommittedRefunds = async (
  db: Tx,
  appointmentId: string,
) => committedOn(db, await readBookingMoney(db, appointmentId));

/**
 * A refund of `newPaise` as the per-payment limit judges it. `pays` is what of the unsent money the refund itself pays:
 * none, the owed part (a hand refund that is not goodwill), or all (an end of the booking or seat). Together they never
 * send back more than was paid.
 */
export function chargeOn(
  paymentId: string,
  committed: CommittedRefund,
  newPaise: number,
  pays: "none" | "owed" | "all",
): RefundCharge {
  // The member's own payment carries the money and its limit.
  if (committed.paidByMember) return { paymentId, newPaise: 0, priorPaise: 0 };
  const { paidPaise, returnedPaise, missedPaise, owedPaise } = committed;
  const left = (paise: number) => Math.max(0, paise - newPaise);
  const unsent = {
    none: missedPaise + owedPaise,
    owed: missedPaise + left(owedPaise),
    all: left(missedPaise + owedPaise),
  }[pays];
  const room = Math.max(0, paidPaise - returnedPaise - newPaise);
  return {
    paymentId,
    newPaise,
    priorPaise: returnedPaise + Math.min(unsent, room),
  };
}

type Pays = Parameters<typeof chargeOn>[3];

/**
 * A door's refund on a booking's payment, and on each payment of a member's that it also gives back (`member`): every
 * one is judged by itself, on what it already gave back and still owes.
 */
export async function chargesWithMembers(
  db: Tx,
  refund: { paymentId: string; newPaise: number; pays: Pays },
  on: CommittedRefund,
  member: readonly MemberReturn[],
): Promise<RefundCharge[]> {
  const { paymentId, newPaise, pays } = refund;
  const charges = [chargeOn(paymentId, on, newPaise, pays)];
  const dueOn = (id: string, returns: readonly MemberReturn[]) =>
    returns
      .filter((r) => r.paymentId === id)
      .reduce((sum, r) => sum + r.paise, 0);
  for (const { paymentId: id, paise } of member) {
    const own = await readCommittedRefunds(db, id);
    const missed = dueOn(id, on.member.missed);
    const owed = dueOn(id, on.member.owed);
    // This refund pays what the booking still owed the member as it pays the booking's own, never what the payment owes itself.
    const paid = pays === "all" ? missed + owed : owed;
    charges.push(
      chargeOn(
        id,
        {
          ...own,
          returnedPaise:
            own.returnedPaise + (on.paidByMember?.approvedPaise ?? 0),
          missedPaise: own.owedPaise + (pays === "all" ? 0 : missed),
          owedPaise: paid,
        },
        paise,
        pays === "none" ? "none" : "owed",
      ),
    );
  }
  return charges;
}

/** {@link chargesWithMembers} for a door's refund of an amount. `member` is what a mentorship's sessions it takes off give back; a refund of all that is left gives everything back. */
export async function refundCharges(
  db: Tx,
  refund: { paymentId: string; newPaise: number; pays: Pays },
  opts: { on: CommittedRefund; isGoodwill?: boolean; member?: MemberReturn[] },
): Promise<RefundCharge[]> {
  const { payment, isPlan } = await refundedByHand(db, refund.paymentId);
  const beside = await memberReturnsBeside(db, payment, refund.newPaise, {
    isPlan,
    isGoodwill: opts.isGoodwill,
  });
  return chargesWithMembers(
    db,
    refund,
    opts.on,
    beside.length > 0 ? beside : (opts.member ?? []),
  );
}

/** `member`, for a mentorship, is what its members get back for the session on their own payments. */
type Share = {
  paymentId: string;
  newPaise: number;
  member?: readonly MemberReturn[];
};

/** An expert absent from a consultation or a paid trial refunds the whole booking at once, unless an earlier ruling already did. */
async function absentExpertShares(
  db: Tx,
  money: BookingMoney,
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
  for (const payment of money.payments) {
    shares.push({
      paymentId: payment.id,
      newPaise: await wholeReturnPaise(db, payment),
    });
  }
  return shares;
}

/** What a void the learner's cancel had priced on its terms is still owed once it is ruled owed in full: the ruling's own price. */
async function restOfShare(
  db: Tx,
  plan: NonNullable<BookingMoney["mentorship"]>,
  session: SessionRow,
): Promise<Share[]> {
  const close = await readPlanClose(
    db,
    { mentorshipId: plan.id, status: plan.status },
    session.appointmentId,
  );
  if (!close?.cancel) return [];
  const { paymentId, quote } = close.cancel;
  const { paise, member } = await lateOutageRefunds(db, session, close, {
    paymentId,
    sessionsTotal: quote.sessionsTotal,
  });
  return [{ paymentId, newPaise: paise, member }];
}

/** What voiding one session of a plan sends: at its end while it runs, or at once on a plan that closed counting it as held. */
async function planShares(
  db: Tx,
  money: BookingMoney,
  plan: NonNullable<BookingMoney["mentorship"]>,
  session: SessionRow,
  decision: SessionDecision,
): Promise<Share[]> {
  const total = sessionsTotalOf(plan);
  const wasVoid = session.completionStatus === "VOIDED";
  const settlesAtEnd =
    plan.status === "APPROVED" || (plan.status === "COMPLETED" && wasVoid);
  if (settlesAtEnd && (session.seatsSettledAt || refundStarted(session))) {
    return [];
  }
  // A cancelled, expired or rejected plan's own refund paid its final voids; one ruled owed in full tops up a cancel's.
  if (!settlesAtEnd && wasVoid && isSettleableVoidVerdict(session)) {
    return isOwedInFull(decision) ? restOfShare(db, plan, session) : [];
  }
  const { standing, voids } = planCounts(money, total, session);
  const close = settlesAtEnd
    ? null
    : await readPlanClose(
        db,
        { mentorshipId: plan.id, status: plan.status },
        session.appointmentId,
      );
  const shares: Share[] = [];
  for (const payment of money.payments) {
    const priced = async (): Promise<Omit<Share, "paymentId">> => {
      if (isCredit(payment)) {
        // Credit comes back whole when nothing of the plan stands; any part of it is a person's to return.
        const whole = settlesAtEnd ? standing === 0 : total === 1;
        return { newPaise: whole ? await wholeReturnPaise(db, payment) : 0 };
      }
      if (settlesAtEnd) {
        const pricing = await planPricing(db, payment);
        const endPaise = (lost: number) =>
          planEndPaise(plan.id, payment, lost, total, pricing, session.id);
        return {
          newPaise: endPaise(voids + 1) - endPaise(voids),
          member: pricing.memberReturns(
            pricing
              .lostAtEnd(voids + 1, session.id)
              .memberParts.map(
                (paise, i) =>
                  paise - pricing.lostAtEnd(voids, session.id).memberParts[i],
              ),
          ),
        };
      }
      const { sharePaise, member } = await lateSessionShare(db, payment, {
        sessionsTotal: total,
        sessionId: session.id,
        sessions: money.sessions,
        closedAt: close?.at ?? null,
      });
      return {
        newPaise: lateNoShowRefundPaise(payment, session.id, sharePaise),
        member,
      };
    };
    shares.push({ paymentId: payment.id, ...(await priced()) });
  }
  return shares;
}

async function sharesOf(
  db: Tx,
  money: BookingMoney,
  session: SessionRow,
  decision: SessionDecision,
): Promise<Share[]> {
  const { mentorship, parent, isClass } = money;
  if (mentorship) return planShares(db, money, mentorship, session, decision);
  if (money.trial && decision === "HOST_ABSENT") {
    return absentExpertShares(db, money, session);
  }
  if (!parent) return [];
  // A class session not held also owes each seat released after it its share; what a cancelled class's expert missed a person decides.
  const released =
    isClass && (decision === "PLATFORM_OUTAGE" || parent.status !== "CANCELLED")
      ? (await releasedSeatsOwed(db, session, { write: false })).map(
          ({ paymentId, amountPaise }) => ({
            paymentId,
            newPaise: amountPaise,
          }),
        )
      : [];
  // A cancelled booking's cancel settled its live seats.
  if (parent.status === "CANCELLED") return released;
  if (money.consultation && decision === "HOST_ABSENT") {
    return absentExpertShares(db, money, session);
  }
  if (session.seatsSettledAt || refundStarted(session)) return released;
  const live = money.payments.map((payment) => ({
    paymentId: payment.id,
    newPaise: missedSessionPaise(
      money,
      payment,
      session,
      occurrenceRefundKey(session.id, payment.id),
    ),
  }));
  return [...live, ...released];
}

/** The charges the staff limits judge for `decision` on the session; none for a session that does not exist. */
export async function sessionRefundCharges(
  db: Tx,
  occurrenceId: string,
  decision: SessionDecision,
): Promise<RefundCharge[]> {
  if (!canRefundSession(decision)) return [];
  const session = await db.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: SESSION_SELECT,
  });
  if (!session) return [];
  const money = await readBookingMoney(db, session.appointmentId);
  const shares = await sharesOf(db, money, session, decision);
  if (!shares.some((s) => s.newPaise > 0 || (s.member ?? []).length > 0)) {
    return [];
  }
  const committed = await committedOn(db, money, { except: session });
  const charges: RefundCharge[] = [];
  for (const { paymentId, newPaise, member } of shares) {
    const on = committed.get(paymentId);
    const payment = money.payments.find((p) => p.id === paymentId);
    if (!on || !payment) continue;
    const isPlan = money.mentorship !== null;
    const beside = money.withPaidCharges.has(paymentId)
      ? await memberReturnsBeside(db, payment, newPaise, { isPlan })
      : [];
    charges.push(
      ...(await chargesWithMembers(
        db,
        { paymentId, newPaise, pays: "none" },
        on,
        member ?? beside,
      )),
    );
  }
  return charges.filter((charge) => charge.newPaise > 0);
}

/**
 * `sessionRefundCharges` with the pay a corrected ruling moves on a session already void. That pay is judged with what
 * the same decision refunds, never with the learner's refund that already ran: nearly every correction follows one.
 */
export async function sessionLimitCharges(
  db: Tx,
  occurrenceId: string,
  decision: SessionDecision,
): Promise<{ refunds: RefundCharge[]; limited: RefundCharge[] }> {
  const refunds = await sessionRefundCharges(db, occurrenceId, decision);
  if (decision === "CANCEL_SESSION" || !canRefundSession(decision)) {
    return { refunds, limited: refunds };
  }
  const session = await db.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: {
      completionStatus: true,
      appointment: {
        select: {
          payments: {
            where: { paymentStatus: "SUCCEEDED", deletedAt: null },
            select: { id: true },
          },
        },
      },
    },
  });
  if (session?.completionStatus !== "VOIDED") {
    return { refunds, limited: refunds };
  }
  const pay = await correctedPayPaise(
    db,
    session.appointment.payments.map((p) => p.id),
    {
      occurrenceId,
      byPlatform: isPlatforms({
        completionStatus: "VOIDED",
        outcome: decision,
      }),
    },
  );
  const corrections = [...pay].map(([paymentId, newPaise]) => ({
    paymentId,
    newPaise,
    priorPaise: refunds
      .filter((r) => r.paymentId === paymentId)
      .reduce((sum, r) => sum + r.newPaise, 0),
  }));
  return { refunds, limited: [...refunds, ...corrections] };
}
