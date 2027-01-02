/**
 * #1771 K-5 — the admin refund doors' arithmetic. The refund itself always
 * goes through `refundBookingPayment`; this only prices a ladder override.
 */

import {
  answeredRefund,
  asPersonRefunds,
  memberPartOfPrice,
  readPaidByMember,
} from "@/lib/payments/billing/paid-by-member";
import { seatJoinedAt } from "@/lib/booking/seat-session";
import { storedSessionsSold } from "@/lib/booking/class-series";
import { occurrenceRefundKey } from "@/lib/booking/seat-session-refund";
import { reportSeatSessionsUnknown } from "@/lib/booking/seat-sessions-unknown";
import {
  failedSessionRefundPaise,
  readSessionShare,
  sessionNumberRefunded,
} from "@/lib/booking/session-number-refunds";

import prisma from "@/lib/prisma";
import { resolveBookingRefundContext } from "@/lib/booking/cancellation-scope";
import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import { quoteBookingRefund } from "@/lib/payments/operations/cancellation-policy";
import {
  assertRefundReplayMatches,
  findDedupedRefund,
  RefundGatewayError,
  type RefundReplayRequest,
} from "@/lib/payments/operations/refund";
import { refundMetadataSchema } from "@/schemas/refund-metadata";
import { formatCurrencyAmount } from "@/utils/formatting";
import { OpsRefusal } from "./ops-refusal-error";
import type { PricedRequest } from "./ops-action-log";
import { LIVE_PARTICIPANT_STATUSES } from "@/lib/booking/participants";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
  RETURNED_REFUND_STATUSES,
} from "@/lib/payments/refundable-balance";
import type { BookingRefundResult } from "@/lib/payments/operations/booking-refund";

/**
 * The cancellation quote with every rung replaced by `tierOverridePct`: the
 * same proration and the same clamp to the refundable balance, so an override
 * can lift or lower the percentage but never the base it applies to. The
 * override rides the expert-initiated rung, which the ladder applies to
 * every session whatever its notice.
 */
export async function ladderOverrideAmount(
  paymentId: string,
  tierOverridePct: number,
): Promise<{ amountPaise: number; proratedBasePaise: number }> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId, deletedAt: null },
    select: {
      paymentIntent: true,
      appointment: {
        select: {
          id: true,
          consultationId: true,
          mentorshipId: true,
          classId: true,
          webinarId: true,
        },
      },
    },
  });
  const appointment = payment?.appointment;
  if (!payment || !appointment) {
    throw new OpsRefusal("PAYMENT_NOT_FOUND", "Payment not found.", 404);
  }
  if (appointment.classId || appointment.webinarId) {
    throw new OpsRefusal(
      "LADDER_OVERRIDE_ONE_TO_ONE",
      "A ladder override prices a 1:1 booking; refund a class or webinar seat by amount.",
    );
  }
  if (fundingRailForIntent(payment.paymentIntent) === "CREDITS") {
    throw new OpsRefusal(
      "CREDIT_FUNDED",
      "This booking was paid in credits, which come back whole — use a full refund.",
    );
  }
  const ctx = await resolveBookingRefundContext({
    appointmentId: appointment.id,
    consultationId: appointment.consultationId,
    mentorshipId: appointment.mentorshipId,
  });
  if (ctx.paidPayment?.id !== paymentId) {
    throw new OpsRefusal(
      "NOTHING_TO_REFUND",
      "This payment is not the one funding the booking.",
    );
  }
  const quote = quoteBookingRefund({
    policy: { ...ctx.policy, expertInitiatedPct: tierOverridePct },
    hoursUntilNextSession: ctx.hoursUntilNextSession,
    slotsTotal: ctx.slotsTotal,
    sessionsRemaining: ctx.sessionsRemaining,
    sessionsTotal: ctx.sessionsTotal,
    sessionsRefunded: ctx.sessionsRefunded,
    sessionsCompleted: ctx.sessionsCompleted,
    scheduledStarts: ctx.scheduledStarts,
    nowMs: ctx.quotedAtMs,
    alreadyRefundedPaise: ctx.alreadyRefundedPaise,
    payers: ctx.payers,
    isMentorship: !!appointment.mentorshipId,
    isExpertInitiated: true,
    isFreeCreditFunded: false,
    grossPaise: ctx.paidPayment.amountPaise,
    refundablePaise: ctx.paidPayment.refundablePaise,
  });
  const { paidByMember } = ctx.paidPayment;
  if (paidByMember) {
    // The tier is of the session's price; what is sent is the same share of the member's money.
    const inTheirMoney = (paise: number) =>
      memberPartOfPrice(paidByMember, paise).refundPaise;
    return {
      amountPaise: inTheirMoney(quote.refundPaise),
      proratedBasePaise: inTheirMoney(quote.proratedBasePaise),
    };
  }
  return {
    amountPaise: quote.refundPaise,
    proratedBasePaise: quote.proratedBasePaise,
  };
}

const SETTLED_OWED_METADATA = refundMetadataSchema
  .pick({ settledOwed: true })
  .required();

/**
 * A gateway refund whose call threw after its keyed row was reserved is in
 * flight, not failed: the row stays PENDING for the reconcile cron (#779).
 * The door answers that row, so the retry and the first call agree (QA #1824).
 */
export async function refundInFlightOr(
  err: unknown,
  dedupeKey: string,
  request: RefundReplayRequest,
) {
  if (!(err instanceof RefundGatewayError)) throw err;
  const row = await findDedupedRefund(dedupeKey, request).catch(() => null);
  if (!row) {
    throw new OpsRefusal(
      "GATEWAY_REFUND_FAILED",
      "The gateway refused the refund and nothing is pending — check the payment and try again.",
      502,
    );
  }
  // A hand refund still in flight has already settled the owed refund it took over.
  const recorded = await prisma.refund
    .findUnique({ where: { id: row.refundId }, select: { metadata: true } })
    .then((r) => SETTLED_OWED_METADATA.safeParse(r?.metadata))
    .catch(() => null);
  return {
    refundId: row.refundId,
    amountRefundedPaise: row.amountRefundedPaise,
    rail: "GATEWAY" as const,
    status: row.status,
    ...(recorded?.success ? { settledOwed: recorded.data.settledOwed } : {}),
  };
}

/** The key an operator's refund goes under, and the class session it pays only a part of. */
export type IssueRefundKeys = { dedupeKey: string; paysSession?: string };

/**
 * An operator's refund of a named session goes under the session's own key, so it is refunded once. One of less
 * than a class session still owes goes under the click's key and records its part, so the learner's option, the
 * make-up's remedy and the seat's own refund still return the rest. A UUID has no colon: never equals `ops:credits:…`.
 */
export async function issueRefundKeys(body: {
  paymentId: string;
  idempotencyKey: string;
  occurrenceId?: string;
  amountPaise?: number;
}): Promise<IssueRefundKeys> {
  const { paymentId, occurrenceId, amountPaise } = body;
  const clickKey = `ops:${body.idempotencyKey}`;
  if (!occurrenceId) return { dedupeKey: clickKey };
  const sessionKey = occurrenceRefundKey(occurrenceId, paymentId);
  const whole = { dedupeKey: sessionKey };
  if (amountPaise === undefined) return whole;
  const part = { dedupeKey: clickKey, paysSession: sessionKey };
  // A repeated click answers the refund it already made, under whichever key that was.
  const made = await prisma.refund.findMany({
    where: {
      dedupeKey: { in: [clickKey, sessionKey] },
      status: { in: ["SUCCEEDED", "PENDING"] },
    },
    select: { dedupeKey: true },
  });
  if (made.some((r) => r.dedupeKey === clickKey)) return part;
  if (made.length > 0) return whole;
  return amountPaise < (await classSessionLeftPaise(paymentId, occurrenceId))
    ? part
    : whole;
}

/** What a class session still owes a live seat's payment: its owed refund's figure while one waits under its key, else its price less the parts returned; 0 for any other session. */
async function classSessionLeftPaise(
  paymentId: string,
  occurrenceId: string,
): Promise<number> {
  const occurrence = await prisma.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: {
      appointmentId: true,
      ordinal: true,
      appointment: { select: { classId: true } },
    },
  });
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId, deletedAt: null },
    select: {
      appointmentId: true,
      userId: true,
      refundOwedKey: true,
      refundOwedPaise: true,
    },
  });
  const { appointmentId, ordinal } = occurrence ?? {};
  if (
    !occurrence?.appointment.classId ||
    !appointmentId ||
    ordinal === undefined ||
    payment?.appointmentId !== appointmentId
  ) {
    return 0;
  }
  const seat = await prisma.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      status: { in: LIVE_PARTICIPANT_STATUSES },
      OR: [{ paymentId }, { paymentId: null, userId: payment.userId }],
    },
    select: { id: true },
  });
  if (!seat) return 0;
  if (payment.refundOwedKey === occurrenceRefundKey(occurrenceId, paymentId)) {
    return Number(payment.refundOwedPaise ?? 0);
  }
  const share = await readSessionShare(prisma, {
    appointmentId,
    paymentId,
    ordinal,
  });
  return share.outstandingPaise;
}

/** A booking its member pays whole has no session of its own payment to refund. */
async function assertNotPaidByMember(
  payment: Parameters<typeof readPaidByMember>[1][number],
): Promise<void> {
  if ((await readPaidByMember(prisma, [payment])).size === 0) return;
  throw new OpsRefusal(
    "MEMBER_PAID_SEAT",
    "The learner paid for this place themselves. Refund an amount of what they paid, without naming a session.",
  );
}

/** The live seat the payment funds; one that left still takes the retry of its session refund that failed at the bank, which the writer caps. */
async function seatTakingSession(
  appointmentId: string,
  { id: paymentId, userId }: { id: string; userId: string },
  sessionKey: string,
) {
  const seatOf = (live: boolean) =>
    prisma.appointmentParticipant.findFirst({
      where: {
        appointmentId,
        userId,
        ...(live ? { status: { in: LIVE_PARTICIPANT_STATUSES } } : {}),
        OR: [{ paymentId }, { paymentId: null }],
      },
      select: {
        id: true,
        createdAt: true,
        holdStartedAt: true,
        sessionsSold: true,
      },
    });
  const live = await seatOf(true);
  if (live) return live;
  const failedPaise = await failedSessionRefundPaise(prisma, {
    paymentId,
    key: sessionKey,
  });
  return failedPaise === null ? null : seatOf(false);
}

/** The occurrence must sit on the payment's booking under a live seat it funds, or one a failed session refund names. */
async function assertSessionOnPayment(
  paymentId: string,
  occurrenceId: string,
  amountPaise: number | undefined,
) {
  const sessionKey = occurrenceRefundKey(occurrenceId, paymentId);
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId, deletedAt: null },
    select: {
      appointmentId: true,
      id: true,
      paymentIntent: true,
      userId: true,
      amountPaise: true,
      createdAt: true,
      ...REFUNDABLE_BALANCE_SELECT,
    },
  });
  const occurrence = await prisma.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: {
      appointmentId: true,
      startsAt: true,
      ordinal: true,
      appointment: { select: { classId: true } },
    },
  });
  const seat =
    payment?.appointmentId &&
    occurrence?.appointmentId === payment.appointmentId
      ? await seatTakingSession(payment.appointmentId, payment, sessionKey)
      : null;
  if (payment) await assertNotPaidByMember(payment);
  if (!seat || !payment || !occurrence) {
    throw new OpsRefusal(
      "SESSION_NOT_ON_PAYMENT",
      "That session is not part of this payment's booking, or the payment holds no live seat for it.",
    );
  }
  // A class seat owns the session numbers it was sold, make-ups included.
  if (occurrence.appointment.classId) {
    if (seat.sessionsSold.length === 0) {
      await reportSeatSessionsUnknown(seat.id);
    }
    if (!storedSessionsSold(seat).includes(occurrence.ordinal)) {
      throw new OpsRefusal(
        "SESSION_NOT_SOLD",
        "This seat was not sold that session, so it was never owed it.",
      );
    }
    // A sold session is refunded once, whichever of its occurrences the refund named.
    if (
      await sessionNumberRefunded(prisma, {
        appointmentId: occurrence.appointmentId,
        paymentId,
        ordinal: occurrence.ordinal,
        exceptKey: sessionKey,
      })
    ) {
      throw new OpsRefusal(
        "SESSION_ALREADY_REFUNDED",
        "This session can no longer be refunded.",
      );
    }
    // Once a part of it was returned, no more than the rest goes back for the session.
    const { partPaid, outstandingPaise } = await readSessionShare(prisma, {
      appointmentId: occurrence.appointmentId,
      paymentId,
      ordinal: occurrence.ordinal,
      exceptKey: sessionKey,
    });
    if (partPaid && (amountPaise ?? Infinity) > outstandingPaise) {
      throw new OpsRefusal(
        "AMOUNT_OVER_SESSION",
        `At most ${formatCurrencyAmount(outstandingPaise, "INR")} of this session is left to refund.`,
        422,
      );
    }
    return payment;
  }
  // The ledger's join time: the paid hold, or the later of the seat and payment rows on an unstamped seat.
  if (occurrence.startsAt <= seatJoinedAt(seat, payment)) {
    throw new OpsRefusal(
      "SESSION_BEFORE_SEAT",
      "That session started before this seat was bought, so the seat was never owed it.",
    );
  }
  return payment;
}

/**
 * A session key refunds once. A retry with no amount, or with the stored amount, replays it on its payment, even
 * after it ended the seat; a different amount is a reused key (422 `IDEMPOTENCY_KEY_REUSED`), never deduped.
 */
export async function assertSessionRefundable(args: {
  paymentId: string;
  occurrenceId: string;
  dedupeKey: string;
  amountPaise: number | undefined;
}): Promise<void> {
  const prior = await prisma.refund.findUnique({
    where: { dedupeKey: args.dedupeKey },
    select: {
      paymentId: true,
      amountPaise: true,
      status: true,
      purpose: true,
      metadata: true,
    },
  });
  if (!prior || prior.status === "FAILED" || prior.status === "CANCELLED") {
    await assertSessionOnPayment(
      args.paymentId,
      args.occurrenceId,
      args.amountPaise,
    );
    return;
  }
  // The key names the session and payment, so the stored refund is judged without the seat.
  assertRefundReplayMatches(prior, {
    paymentId: args.paymentId,
    amountPaise: args.amountPaise,
  });
}

/** What a full refund of this payment would return now; 0 when it is unknown. */
export async function refundablePaymentPaise(
  paymentId: string,
): Promise<number> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId, deletedAt: null },
    select: {
      id: true,
      amountPaise: true,
      paymentIntent: true,
      ...REFUNDABLE_BALANCE_SELECT,
    },
  });
  if (!payment) return 0;
  const money = await asPersonRefunds(prisma, payment);
  return refundableBalancePaise(money.amountPaise, money);
}

/** The most a non-replay refund run may send: what the door's pricing cleared. */
export function clearedRefundPaise(priced: PricedRequest | undefined): number {
  if (!priced) {
    throw new OpsRefusal(
      "REFUND_NOT_PRICED",
      "This refund has no priced amount. Open it again.",
    );
  }
  return priced.amountPaise;
}

/**
 * What a full refund sends: its cleared figure. Only a credit-funded payment prices at ₹0 and its rail takes
 * no amount; any other ₹0 is refused, so a balance freed after pricing is never sent unpriced.
 */
export async function fullRefundAmount(
  paymentId: string,
  clearedPaise: number,
): Promise<number | undefined> {
  if (clearedPaise > 0) return clearedPaise;
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: { paymentIntent: true },
  });
  if (fundingRailForIntent(payment?.paymentIntent) === "CREDITS") {
    return undefined;
  }
  throw new OpsRefusal(
    "NOTHING_TO_REFUND",
    "Nothing on this payment can be refunded now. Open the refund again to see its balance.",
  );
}

/** Refuses a refund whose figure moved since it was priced; nothing is sent. */
export function assertQuoteUnchanged(
  clearedPaise: number,
  quotePaise: number,
): void {
  if (clearedPaise === quotePaise) return;
  throw new OpsRefusal(
    "REFUND_QUOTE_CHANGED",
    "The refundable amount changed since this refund was priced. Open the refund again to see the new figure.",
    409,
    { clearedPaise, quotePaise },
  );
}

/** A whole-event run may send less than was cleared, as when a seat was refunded since, but never more: a larger plan is a moved quote. */
export function assertNotAboveCleared(
  clearedPaise: number,
  plannedPaise: number,
): void {
  if (plannedPaise > clearedPaise) {
    assertQuoteUnchanged(clearedPaise, plannedPaise);
  }
}

/**
 * A moved quote whose key already holds a SUCCEEDED or PENDING refund (a double-click) answers that refund
 * as a replay would; with none, or a FAILED or CANCELLED one, the refusal stands. Read only: the writer releases keys.
 */
export async function refundUnderKeyOr(
  err: unknown,
  dedupeKey: string,
  request: RefundReplayRequest,
): Promise<BookingRefundResult> {
  if (!(err instanceof OpsRefusal) || err.code !== "REFUND_QUOTE_CHANGED") {
    throw err;
  }
  const row = await prisma.refund.findUnique({
    where: { dedupeKey },
    select: {
      id: true,
      paymentId: true,
      amountPaise: true,
      status: true,
      purpose: true,
      metadata: true,
      payment: { select: { paymentIntent: true } },
    },
  });
  if (!row || !RETURNED_REFUND_STATUSES.has(row.status)) throw err;
  assertRefundReplayMatches(row, request);
  const recorded = SETTLED_OWED_METADATA.safeParse(row.metadata);
  const answer = await answeredRefund(prisma, row);
  return {
    refundId: row.id,
    amountRefundedPaise: answer.amountPaise,
    rail: answer.toMember
      ? "GATEWAY"
      : fundingRailForIntent(row.payment.paymentIntent),
    status: answer.status === "SUCCEEDED" ? "SUCCEEDED" : "PENDING",
    replayed: true,
    ...(recorded.success ? { settledOwed: recorded.data.settledOwed } : {}),
  };
}
