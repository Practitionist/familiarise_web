/** A person's answer to a refund left to them: a refund under the row's own key, or "nothing owed"; either closes the row, which is kept. */
import type { RefundStatus } from "@prisma/client";

import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  CLASS_END_UNRECORDED_PREFIX,
  MISSED_SESSION_UNDECIDED_PREFIX,
  namesKnownObligation,
  namesSeatRelease,
  SEAT_SHARE_UNRECORDED_PREFIX,
  UNRECORDED_SHARE_CLOSED_PREFIX,
} from "@/lib/payments/operations/refund-purpose";
import { handRecordedPaise } from "@/lib/payments/operations/top-up-record";
import { refundPaidForPaise } from "@/lib/booking/class-series";
import { sessionKeyOccurrence } from "@/lib/booking/session-number-refunds";
import { expertAbsentRefundKey } from "@/lib/booking/expert-absent-refund";
import { refundNamesSession } from "@/lib/booking/plan-no-show-rules";
import {
  lockPaymentsTx,
  releasePaymentHolds,
  type PaymentHold,
} from "@/lib/payments/payouts/payment-hold";
import {
  classEndHandRefundKey,
  classEndRowMessage,
  classEndRowSchema,
  missedSessionRowMessage,
  missedSessionRowSchema,
  PAYMENT_MONEY_SELECT,
  paymentMoney,
  PERSON_SIZES_NOTE,
  seatShareRefundKey,
  seatShareRowKey,
  seatShareRowMessage,
  seatShareRowSchema,
} from "@/lib/payments/operations/seat-share-row";
import { formatCurrencyAmount } from "@/utils/formatting";
import { recordedOn } from "@/lib/payments/billing/member-paid-record";
import {
  atSessionPrice,
  inPayersMoney,
} from "@/lib/payments/billing/paid-by-member";
import { OpsRefusal } from "./ops-refusal-error";

const LIVE_REFUND_STATUSES = [
  "PENDING",
  "SUCCEEDED",
] as const satisfies readonly RefundStatus[];

/** A row as its answer reads it: the payment, the most a hand refund may send for it, and the refund key that names it. */
export type UnrecordedShareRow = {
  id: string;
  paymentId: string;
  /** The key of the row's hold on the payment's earnings. */
  holdRef: string;
  /** The row's own figure: the undelivered share, what a late refund's row held, or the class end's unplaced sessions. */
  sharePaise: number;
  refundKey: string;
  /** What refunds sent before the row had already returned of its figure. */
  returnedPaise: number;
  /** The live refunds the row was written on. */
  knownRefundIds: readonly string[];
  /** Whether a refund under this key, or recorded as paying it, paid for what the row's figure counts. */
  ofShare: (key: string) => boolean;
  /** The row's text with the payment's money as it stands. */
  messageOf: (money: PaymentMoney) => string;
};

type PaymentMoney = ReturnType<typeof paymentMoney>;

type ShareEvent = {
  id: string;
  correlationId: string | null;
  context: unknown;
};

/** Whether a correlation id is one of the rows a person sizes. */
export const isUnrecordedShareRow = (correlationId: string | null) =>
  !!correlationId &&
  (correlationId.startsWith(SEAT_SHARE_UNRECORDED_PREFIX) ||
    correlationId.startsWith(CLASS_END_UNRECORDED_PREFIX) ||
    correlationId.startsWith(MISSED_SESSION_UNDECIDED_PREFIX));

export const unrecordedShareClosedKey = (rowId: string) =>
  `${UNRECORDED_SHARE_CLOSED_PREFIX}${rowId}`;

/** The row's facts from its stored event, or null when the event is not such a row or its context does not parse. */
export function unrecordedShareRowOf(e: ShareEvent): UnrecordedShareRow | null {
  if (e.correlationId?.startsWith(SEAT_SHARE_UNRECORDED_PREFIX)) {
    const row = seatShareRowSchema.safeParse(e.context);
    if (!row.success) return null;
    return {
      id: e.id,
      paymentId: row.data.paymentId,
      holdRef: e.correlationId,
      sharePaise: row.data.undeliveredPaise ?? row.data.late?.heldPaise ?? 0,
      refundKey: seatShareRefundKey(e.id, row.data.paymentId),
      returnedPaise: row.data.returnedPaise,
      knownRefundIds: row.data.refundIds,
      ofShare: (key) => {
        const session = sessionKeyOccurrence(key, row.data.paymentId);
        return session === null
          ? namesSeatRelease(key)
          : !row.data.deliveredOccurrenceIds.includes(session);
      },
      messageOf: (money) => seatShareRowMessage(row.data, money),
    };
  }
  if (e.correlationId?.startsWith(CLASS_END_UNRECORDED_PREFIX)) {
    const row = classEndRowSchema.safeParse(e.context);
    if (!row.success) return null;
    return {
      id: e.id,
      paymentId: row.data.paymentId,
      holdRef: e.correlationId,
      sharePaise: row.data.unplacedPaise,
      refundKey: classEndHandRefundKey(row.data.classId, row.data.paymentId),
      // The class end's figure is already net of what the class paid back for these sessions.
      returnedPaise: 0,
      knownRefundIds: row.data.refundIds,
      // Every session with a row was scheduled, and the figure is for those that never were.
      ofShare: (key) =>
        sessionKeyOccurrence(key, row.data.paymentId) === null &&
        namesSeatRelease(key),
      messageOf: (money) => classEndRowMessage(row.data, money),
    };
  }
  if (e.correlationId?.startsWith(MISSED_SESSION_UNDECIDED_PREFIX)) {
    const row = missedSessionRowSchema.safeParse(e.context);
    if (!row.success) return null;
    const { paymentId, occurrenceId } = row.data;
    return {
      id: e.id,
      paymentId,
      holdRef: e.correlationId,
      sharePaise: row.data.sharePaise,
      refundKey: expertAbsentRefundKey(occurrenceId, paymentId),
      // The figure is already net of what was returned for the session.
      returnedPaise: 0,
      knownRefundIds: row.data.refundIds,
      ofShare: (key) => refundNamesSession(key, occurrenceId),
      messageOf: (money) => missedSessionRowMessage(row.data, money),
    };
  }
  return null;
}

/** The ids of rows answered by a live refund under their key or a "nothing owed" close, in two reads; a failed refund gives its key up and reopens its row. */
export async function answeredUnrecordedShares(
  db: PrismaLike,
  rows: readonly UnrecordedShareRow[],
  answeredBy: readonly RefundStatus[] = LIVE_REFUND_STATUSES,
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const refunds = await db.refund.findMany({
    where: {
      dedupeKey: { in: rows.map((r) => r.refundKey) },
      status: { in: [...answeredBy] },
    },
    select: { dedupeKey: true },
  });
  const closes = await db.systemEvent.findMany({
    where: {
      correlationId: { in: rows.map((r) => unrecordedShareClosedKey(r.id)) },
    },
    select: { correlationId: true },
  });
  const refunded = new Set(refunds.map((r) => r.dedupeKey));
  const closed = new Set(closes.map((c) => c.correlationId));
  return new Set(
    rows
      .filter(
        (r) =>
          refunded.has(r.refundKey) ||
          closed.has(unrecordedShareClosedKey(r.id)),
      )
      .map((r) => r.id),
  );
}

/** The holds these payments' rows still keep on their earnings, for earnings written after the rows and for a payout's send: a refund under a row's key ends its hold only once settled. */
export async function holdsOfUnansweredShares(
  db: PrismaLike,
  paymentIds: readonly string[],
): Promise<PaymentHold[]> {
  if (paymentIds.length === 0) return [];
  const events = await db.systemEvent.findMany({
    where: {
      OR: paymentIds.flatMap((paymentId) => [
        { correlationId: seatShareRowKey(paymentId) },
        {
          correlationId: {
            startsWith: CLASS_END_UNRECORDED_PREFIX,
            endsWith: `:pay:${paymentId}`,
          },
        },
        {
          correlationId: {
            startsWith: MISSED_SESSION_UNDECIDED_PREFIX,
            endsWith: `:pay:${paymentId}`,
          },
        },
      ]),
    },
    select: { id: true, correlationId: true, context: true },
  });
  const rows = events.flatMap((e) => unrecordedShareRowOf(e) ?? []);
  const answered = await answeredUnrecordedShares(db, rows, ["SUCCEEDED"]);
  return rows
    .filter((row) => !answered.has(row.id))
    .map(({ paymentId, holdRef }) => ({
      paymentId,
      sourceRef: holdRef,
      note: PERSON_SIZES_NOTE,
    }));
}

/** The row an operator answers, read by its event id; refused when it is not such a row or names another payment. */
export async function readUnrecordedShareRow(
  db: PrismaLike,
  ask: { rowId: string; paymentId: string },
): Promise<UnrecordedShareRow> {
  const event = await db.systemEvent.findUnique({
    where: { id: ask.rowId },
    select: { id: true, correlationId: true, context: true },
  });
  const row = event && unrecordedShareRowOf(event);
  if (!row || row.paymentId !== ask.paymentId) {
    throw new OpsRefusal(
      "ROW_NOT_FOUND",
      "This row is no longer on the list. Refresh the Refunds list: a later release may have replaced it.",
      404,
    );
  }
  return row;
}

/** Refuses a refund on a row an operator already answered "nothing owed". */
async function assertNotClosedNothingOwed(
  db: PrismaLike,
  row: UnrecordedShareRow,
): Promise<void> {
  const closed = await db.systemEvent.findFirst({
    where: { correlationId: unrecordedShareClosedKey(row.id) },
    select: { id: true },
  });
  if (closed) {
    throw new OpsRefusal(
      "ROW_CLOSED",
      "This row was already answered with nothing owed from it. Refund from the payment's page if that has changed.",
    );
  }
}

/** Refuses a hand refund while another door's refund is owed on the payment: that refund settles first, from its own row. */
async function assertNoOwedRefund(
  db: PrismaLike,
  paymentId: string,
): Promise<void> {
  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    select: { refundOwedKey: true },
  });
  if (payment?.refundOwedKey) {
    throw new OpsRefusal(
      "REFUND_OWED_FIRST",
      "Another refund is owed on this payment. Let it settle, or settle it from its own row, then size this one.",
    );
  }
}

/** The payment's money as an open row shows it, and the most the row's refund may send now. */
export type ShareMoney = {
  /** Every live refund on the payment, pending ones included. */
  refundedPaise: number;
  /** The part of it the row was not written on, by any door but this one. */
  refundedSincePaise: number;
  balancePaise: number;
  capPaise: number;
};

/**
 * What one refund sent after the row paid of its share: money its key or its
 * record names for the seat's release or a session the figure counts, and any
 * part that records no purpose, which may be this share's. A refund for a
 * session the seat had, an incident's or a goodwill's, is of another share.
 */
function paidOfSharePaise(
  row: UnrecordedShareRow,
  refund: PaymentMoney["refunds"][number],
): number {
  const unrecordedPaise = namesKnownObligation(refund.dedupeKey)
    ? 0
    : Math.max(0, refund.amountPaise - handRecordedPaise(refund.metadata));
  return (
    refundPaidForPaise(refund, row.paymentId, row.ofShare) + unrecordedPaise
  );
}

/** The live refunds another door made after the row was written. */
const refundsSince = (
  row: UnrecordedShareRow,
  refunds: PaymentMoney["refunds"],
) =>
  refunds.filter(
    (r) => !row.knownRefundIds.includes(r.id) && r.dedupeKey !== row.refundKey,
  );

/** The row's own figure less every refund that paid of that share, never more than the payment's balance, which counts them all. */
export function shareMoneyOf(
  row: UnrecordedShareRow,
  { refunds, balancePaise }: PaymentMoney,
): ShareMoney {
  const sum = (of: typeof refunds) =>
    of.reduce((total, r) => total + r.amountPaise, 0);
  const since = refundsSince(row, refunds);
  const paidSincePaise = since.reduce(
    (total, r) => total + paidOfSharePaise(row, r),
    0,
  );
  return {
    refundedPaise: sum(refunds),
    refundedSincePaise: sum(since),
    balancePaise,
    capPaise: Math.max(
      0,
      Math.min(
        row.sharePaise - row.returnedPaise - paidSincePaise,
        balancePaise,
      ),
    ),
  };
}

type LiveShare = { message: string; sharePaise: number; share: ShareMoney };

/** An open row in the money of whoever gets it: where the member paid the booking whole, a share of its price is theirs in the same part. */
async function shareAsSent(
  db: PrismaLike,
  row: UnrecordedShareRow,
  payment: { id: string; paymentIntent: string } & Parameters<
    typeof paymentMoney
  >[0],
): Promise<LiveShare> {
  const [priced] = await atSessionPrice(db, [payment]);
  const money = paymentMoney(priced);
  const share = shareMoneyOf(row, money);
  const message = row.messageOf(money);
  const by = priced.paidByMember;
  if (!by) return { message, sharePaise: row.sharePaise, share };
  const sentPaise = (refunds: PaymentMoney["refunds"]) =>
    refunds.reduce(
      (sum, r) => sum + (recordedOn(r.metadata)?.sentPaise ?? 0),
      0,
    );
  const theirs = (paise: number) => inPayersMoney(priced, paise);
  return {
    message: `${message} The learner paid all of this booking, so these figures are parts of its price of ${formatCurrencyAmount(by.pricePaise, "INR")}, and what is sent is that part of their own payment.`,
    sharePaise: theirs(row.sharePaise),
    share: {
      refundedPaise: sentPaise(money.refunds),
      refundedSincePaise: sentPaise(refundsSince(row, money.refunds)),
      balancePaise: theirs(share.balancePaise),
      capPaise: theirs(share.capPaise),
    },
  };
}

/**
 * Refuses a refund the row may not send as `db` reads it now. The door asks it
 * to price the click, and the refund's own transaction asks it again.
 */
export async function assertShareRefundFits(
  db: PrismaLike,
  row: UnrecordedShareRow,
  amountPaise: number,
): Promise<void> {
  await assertNotClosedNothingOwed(db, row);
  await assertNoOwedRefund(db, row.paymentId);
  const payment = await db.payment.findUnique({
    where: { id: row.paymentId, deletedAt: null },
    relationLoadStrategy: "join",
    select: PAYMENT_MONEY_SELECT,
  });
  if (!payment) {
    throw new OpsRefusal("PAYMENT_NOT_FOUND", "Payment not found.", 404);
  }
  const { capPaise } = (await shareAsSent(db, row, payment)).share;
  if (amountPaise > capPaise) {
    throw new OpsRefusal(
      "AMOUNT_OVER_SHARE",
      `At most ${formatCurrencyAmount(capPaise, "INR")} can be refunded from this row: its share less the refunds that already paid for it, within what is left on the payment.`,
      422,
    );
  }
}

/** Each row's text and money as they stand, by event id, in one read of the payments; a row whose facts do not parse is absent. */
export async function liveUnrecordedShares(
  db: PrismaLike,
  events: readonly ShareEvent[],
): Promise<Map<string, LiveShare>> {
  const rows = events.flatMap((e) => unrecordedShareRowOf(e) ?? []);
  if (rows.length === 0) return new Map();
  const payments = await db.payment.findMany({
    where: { id: { in: rows.map((r) => r.paymentId) } },
    relationLoadStrategy: "join",
    select: PAYMENT_MONEY_SELECT,
  });
  const live = new Map<string, LiveShare>();
  for (const row of rows) {
    const payment = payments.find((p) => p.id === row.paymentId);
    if (payment) live.set(row.id, await shareAsSent(db, row, payment));
  }
  return live;
}

/** "Nothing owed": closes the row with the operator's reason, ends its hold on the earnings and sends nothing; refused once a refund under the row's key is reserved. */
export async function closeUnrecordedShareNothingOwed(
  tx: Tx,
  input: {
    rowId: string;
    paymentId: string;
    initiatedByUserId: string;
    reason: string;
  },
): Promise<{ paymentId: string; alreadyClosed: boolean }> {
  await readUnrecordedShareRow(tx, input);
  // A refund reservation or a new row under way on the payment commits first; the row is then read again.
  await lockPaymentsTx(tx, [input.paymentId]);
  const row = await readUnrecordedShareRow(tx, input);
  const answered = await answeredUnrecordedShares(tx, [row]);
  if (answered.has(row.id)) {
    const closed = await tx.systemEvent.findFirst({
      where: { correlationId: unrecordedShareClosedKey(row.id) },
      select: { id: true },
    });
    if (closed) return { paymentId: row.paymentId, alreadyClosed: true };
    throw new OpsRefusal(
      "ROW_REFUNDED",
      "This row was already answered with a refund. Check the payment's refunds.",
    );
  }
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "PAYMENT",
    severity: "INFO",
    message: `Payment ${row.paymentId}: an operator decided nothing more is owed for the refund left to a person. Reason: ${input.reason}`,
    context: {
      rowId: row.id,
      paymentId: row.paymentId,
      sharePaise: row.sharePaise,
      outcome: "NOTHING_OWED",
      initiatedByUserId: input.initiatedByUserId,
      reason: input.reason,
    },
    correlationId: unrecordedShareClosedKey(row.id),
  });
  await releasePaymentHolds(
    tx,
    [row.paymentId],
    [row.holdRef],
    input.initiatedByUserId,
  );
  return { paymentId: row.paymentId, alreadyClosed: false };
}

/** The open rows of a list read: the answered ones dropped. */
export async function openUnrecordedShareEvents<E extends ShareEvent>(
  events: readonly E[],
  db: PrismaLike = prisma,
): Promise<E[]> {
  const rows = events.flatMap((e) => unrecordedShareRowOf(e) ?? []);
  const answered = await answeredUnrecordedShares(db, rows);
  return events.filter((e) => !answered.has(e.id));
}
