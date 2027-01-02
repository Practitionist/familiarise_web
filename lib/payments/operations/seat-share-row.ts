/**
 * The one row per payment that leaves a released seat's refund to a person
 * (`seat-share-unrecorded:<paymentId>`): the facts stored on it, and its
 * message, rendered from the payment's refunds as they stand when it is read.
 */
import { Prisma, RefundStatus } from "@prisma/client";
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import { recordSystemEventsTx } from "@/lib/enterprise/system-events";
import {
  disputeAwaitsFigure,
  disputeReturnedPaise,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { LAUNCH_TIMEZONE } from "@/lib/scheduling/weeklyUtcOffset";
import { formatDateLabel, formatDateTimeLabel } from "@/lib/time/display";
import {
  CLASS_END_REFUND_KEY_PREFIX,
  refundPaidForPaise,
  SEAT_SHARE_REFUND_KEY_PREFIX,
} from "@/lib/booking/class-series";
import {
  holdForPersonsAnswer,
  lockPaymentsTx,
  releasePaymentHolds,
} from "@/lib/payments/payouts/payment-hold";
import { expertAbsentSessionOf } from "@/lib/booking/expert-absent-refund";
import { rupees } from "./owed-refund-failure";
import {
  CLASS_END_UNRECORDED_PREFIX,
  MISSED_SESSION_UNDECIDED_PREFIX,
  namesSeatRelease,
  SEAT_SHARE_UNRECORDED_PREFIX,
  type PaymentRefund,
} from "./refund-purpose";

/** Refunds that moved, or are moving, money. */
const LIVE_REFUND_STATUS_LIST: RefundStatus[] = [
  RefundStatus.SUCCEEDED,
  RefundStatus.PENDING,
];
export const LIVE_REFUND_STATUSES: ReadonlySet<string> = new Set(
  LIVE_REFUND_STATUS_LIST,
);

/** A refund that records no purpose and went through after the door that released the seat had read it as failed. */
const lateRefundSchema = z.object({
  refundId: z.string(),
  refundPaise: z.number(),
  /** What the gateway said: the refund went through, or is in flight again. */
  live: z.enum(["processed", "pending"]),
  at: z.string(),
  /** When it failed: the release door's money after this is what the door sized without it. */
  failedSince: z.string(),
  /** The door's stamp cleared for the person instead of sent; 0 when none was. */
  heldPaise: z.number(),
});

/** The live refunds a row was written on, by id: a refund not named here is new to it, and a row that names none treats every refund as new. */
const refundIds = z.array(z.string()).default([]);

/** What the row stores; `undeliveredPaise` is the release's own figure, absent on a late refund's row. */
export const seatShareRowSchema = z.object({
  paymentId: z.string(),
  appointmentId: z.string().nullable(),
  cause: z.string(),
  undeliveredPaise: z.number().optional(),
  bankFigurePaise: z.number(),
  balancePaise: z.number(),
  firstCause: z.string().optional(),
  firstParkedAt: z.string().optional(),
  late: lateRefundSchema.optional(),
  /** What refunds sent before the row had returned of its figure, each for a session it counts. */
  returnedPaise: z.number().default(0),
  /** The sessions the seat was delivered before its release: a refund for one of them is not of this share. */
  deliveredOccurrenceIds: z.array(z.string()).default([]),
  refundIds,
});
export type SeatShareRow = z.infer<typeof seatShareRowSchema>;

/** A live refund as a row reads it; its id and time say whether a late refund's release door made it. */
export type RowRefund = PaymentRefund & {
  status: string;
  id: string;
  createdAt?: Date;
};

/** The money the message reads: the payment's live refunds, the bank's figure and the refundable balance. */
type RowMoney = {
  refunds: readonly RowRefund[];
  bankFigurePaise: number;
  balancePaise: number;
};

const listed = (refunds: readonly RowRefund[]) =>
  refunds
    .map(
      (r) =>
        `${rupees(Number(r.amountPaise))} under ${r.dedupeKey ?? "no key"}`,
    )
    .join("; ");

/** A payment's live refunds as an operator row lists them: settled, then any still pending at the gateway. */
export function refundsSoFarLine(refunds: readonly RowRefund[]): string {
  const settled = refunds.filter((r) => r.status === RefundStatus.SUCCEEDED);
  const pending = refunds.filter((r) => r.status === RefundStatus.PENDING);
  const soFar = `Refunded so far: ${settled.length > 0 ? listed(settled) : "nothing"}.`;
  return pending.length > 0
    ? `${soFar} Pending at the gateway: ${listed(pending)}.`
    : soFar;
}

/** What a late refund's release door paid for the seat's undelivered sessions since it failed, settled and pending. */
function releaseMoney(
  row: SeatShareRow,
  late: NonNullable<SeatShareRow["late"]>,
  refunds: readonly RowRefund[],
) {
  const since = new Date(late.failedSince);
  const ofRelease = (status: string) =>
    refunds
      .filter(
        (r) =>
          r.status === status &&
          r.id !== late.refundId &&
          r.createdAt !== undefined &&
          r.createdAt > since,
      )
      .reduce(
        (sum, r) =>
          sum + refundPaidForPaise(r, row.paymentId, namesSeatRelease),
        0,
      );
  return {
    settledPaise: ofRelease(RefundStatus.SUCCEEDED),
    pendingPaise: ofRelease(RefundStatus.PENDING),
  };
}

/** The late refund's sentences: what it did, then what the release door held, settled and has pending. */
function lateRefundSentences(
  row: SeatShareRow,
  late: NonNullable<SeatShareRow["late"]>,
  refunds: readonly RowRefund[],
): string {
  const on = formatDateLabel(new Date(late.at), { zone: LAUNCH_TIMEZONE });
  const went =
    late.live === "processed"
      ? `went through on ${on}`
      : `was back in flight at the gateway on ${on}`;
  const held =
    late.heldPaise > 0
      ? `, so the ${rupees(late.heldPaise)} owed for the seat's undelivered sessions was held and not sent.`
      : ".";
  const { settledPaise, pendingPaise } = releaseMoney(row, late, refunds);
  const settled =
    settledPaise > 0
      ? ` ${rupees(settledPaise)} was already refunded for the seat's undelivered sessions.`
      : "";
  const pending =
    pendingPaise > 0
      ? ` A ${rupees(pendingPaise)} refund for the seat's undelivered sessions is pending at the gateway. Check its final status before issuing another refund.`
      : "";
  return `a refund of ${rupees(late.refundPaise)} that had failed when the seat was released (${row.cause}) ${went} and records no purpose${held}${settled}${pending}`;
}

/** The row's text, from its stored facts and the money as it stands. */
export function seatShareRowMessage(row: SeatShareRow, money: RowMoney) {
  const figure =
    money.bankFigurePaise > 0
      ? ` The bank took ${rupees(money.bankFigurePaise)} on a dispute.`
      : "";
  const earlier = row.firstCause
    ? ` First parked by ${row.firstCause} at ${row.firstParkedAt ?? "an earlier release"}.`
    : "";
  const facts = refundsSoFarLine(money.refunds);
  const { late } = row;
  const closing =
    late && late.heldPaise > 0
      ? "Check what is still owed and refund only that amount."
      : "Work out what is still owed and refund it by hand.";
  const tail = `${figure} Refundable balance: ${rupees(money.balancePaise)}.${earlier} ${closing}`;
  if (late) {
    return `Payment ${row.paymentId}: ${lateRefundSentences(row, late, money.refunds)} ${facts}${tail}`;
  }
  return `Payment ${row.paymentId}: the seat was released (${row.cause}) and nothing was refunded for it, because a refund on this payment does not record what it paid for. ${facts} Undelivered when released: ${rupees(row.undeliveredPaise ?? 0)}.${tail}`;
}

/** What a class end's row stores; `unplacedPaise` is what the class owed for the sessions it never scheduled. */
export const classEndRowSchema = z.object({
  paymentId: z.string(),
  classId: z.string(),
  sessionsSold: z.number(),
  sessionsUnplaced: z.number(),
  unplacedPaise: z.number(),
  balancePaise: z.number(),
  refundIds,
});
export type ClassEndRow = z.infer<typeof classEndRowSchema>;

/** The class end row's text, from its stored facts and the money as it stands. */
export function classEndRowMessage(
  row: ClassEndRow,
  money: Pick<RowMoney, "refunds" | "balancePaise">,
): string {
  const { sessionsSold: sold, sessionsUnplaced: unplaced } = row;
  return `Payment ${row.paymentId}: class ${row.classId} ended and nothing was refunded for the sessions it never scheduled, because a refund on this payment does not record what it paid for. Sessions sold: ${sold}; scheduled: ${sold - unplaced}. Owed for the ${unplaced} never scheduled: ${rupees(row.unplacedPaise)}. ${refundsSoFarLine(money.refunds)} Refundable balance: ${rupees(money.balancePaise)}. Work out what is still owed and refund it by hand.`;
}

/** The verdicts that blame the expert for a session. */
export const hostMissSchema = z.enum(["HOST_ABSENT", "CUT_SHORT"]);

/** What a missed session's row stores: the share, and the facts a person judges it by. */
export const missedSessionRowSchema = z.object({
  paymentId: z.string(),
  classId: z.string(),
  occurrenceId: z.string(),
  outcome: hostMissSchema,
  startsAt: z.string(),
  endsAt: z.string(),
  /** Minutes the expert's side was in the room inside the booked time; null when no attendance is recorded. */
  hostMinutes: z.number().nullable(),
  cancelledAt: z.string().nullable(),
  cancelledBy: z.string(),
  sharePaise: z.number(),
  refundIds,
});
export type MissedSessionRow = z.infer<typeof missedSessionRowSchema>;

/** The missed session's row text, from its stored facts and the money as it stands. */
export function missedSessionRowMessage(
  row: MissedSessionRow,
  money: Pick<RowMoney, "refunds" | "balancePaise">,
): string {
  const on = (at: string) =>
    formatDateTimeLabel(new Date(at), { zone: LAUNCH_TIMEZONE });
  const booked = Math.round(
    (Date.parse(row.endsAt) - Date.parse(row.startsAt)) / 60_000,
  );
  const verdict = row.outcome === "HOST_ABSENT" ? "expert absent" : "cut short";
  const present =
    row.hostMinutes === null
      ? "No attendance is recorded for the expert."
      : `The expert was present for ${row.hostMinutes} of ${booked} minutes.`;
  const when = row.cancelledAt ? ` on ${on(row.cancelledAt)}` : "";
  return `Payment ${row.paymentId}: the session of ${on(row.startsAt)} was judged ${verdict} after its class was cancelled${when} by ${row.cancelledBy}. ${present} No make-up can come, so decide whether this seat gets the session's share back. Its share: ${rupees(row.sharePaise)}. ${refundsSoFarLine(money.refunds)} Refundable balance: ${rupees(money.balancePaise)}.`;
}

/** What a parked row keeps of the first door that parked the payment. */
const firstParkSchema = z.object({
  cause: z.string(),
  firstCause: z.string().optional(),
  firstParkedAt: z.string().optional(),
});

export const seatShareRowKey = (paymentId: string) =>
  `${SEAT_SHARE_UNRECORDED_PREFIX}${paymentId}`;

export const classEndRowKey = (classId: string, paymentId: string) =>
  `${CLASS_END_UNRECORDED_PREFIX}${classId}:pay:${paymentId}`;

/** What every row of one missed session starts with. */
export const missedSessionRowOccurrenceKey = (occurrenceId: string) =>
  `${MISSED_SESSION_UNDECIDED_PREFIX}${occurrenceId}:`;

export const missedSessionRowKey = (occurrenceId: string, paymentId: string) =>
  `${missedSessionRowOccurrenceKey(occurrenceId)}pay:${paymentId}`;

/** The note on the hold a row left to a person keeps on its payment's earnings. */
export const PERSON_SIZES_NOTE =
  "A refund on this payment is left to a person. Answer its row in Refunds → Needs human; the hold ends with the answer.";

/** The refund key of a seat's row; the row's event id keeps a later row's refund apart. */
export const seatShareRefundKey = (rowId: string, paymentId: string) =>
  `${SEAT_SHARE_REFUND_KEY_PREFIX}${rowId}:pay:${paymentId}`;

/** The refund key of a class end's row: a class-end key the class's own door and every later reader count, never the automatic marker's. */
export const classEndHandRefundKey = (classId: string, paymentId: string) =>
  `${CLASS_END_REFUND_KEY_PREFIX}${classId}:hand:pay:${paymentId}`;

/**
 * In the transaction that settles a refund: a refund under a row's own key
 * answers the row, so the row's hold on the earnings ends. A seat's row
 * written after the one the refund answers keeps the hold.
 */
export async function releaseHoldAnsweredByRefundTx(
  tx: Tx,
  paymentId: string,
  refundKey: string | null,
): Promise<void> {
  if (refundKey?.startsWith(SEAT_SHARE_REFUND_KEY_PREFIX)) {
    const rowKey = seatShareRowKey(paymentId);
    const row = await tx.systemEvent.findFirst({
      where: { correlationId: rowKey },
      select: { id: true },
    });
    if (row && refundKey !== seatShareRefundKey(row.id, paymentId)) return;
    await releasePaymentHolds(tx, [paymentId], [rowKey], null);
    return;
  }
  const missed = expertAbsentSessionOf(refundKey);
  if (missed) {
    await releasePaymentHolds(
      tx,
      [paymentId],
      [missedSessionRowKey(missed, paymentId)],
      null,
    );
    return;
  }
  const classId =
    refundKey?.startsWith(CLASS_END_REFUND_KEY_PREFIX) &&
    refundKey.slice(CLASS_END_REFUND_KEY_PREFIX.length).split(":")[0];
  if (classId && refundKey === classEndHandRefundKey(classId, paymentId)) {
    await releasePaymentHolds(
      tx,
      [paymentId],
      [classEndRowKey(classId, paymentId)],
      null,
    );
  }
}

/**
 * Writes one row per payment, each with the refunds it was decided on, and
 * holds the payment's earnings until the row is answered. A row that replaces
 * an earlier one for its payment keeps the first door's cause and time;
 * nothing is preset.
 */
export async function recordSeatShareRowsTx(
  tx: Tx,
  rows: readonly {
    row: Omit<SeatShareRow, "firstCause" | "firstParkedAt" | "refundIds">;
    refunds: readonly RowRefund[];
  }[],
): Promise<void> {
  if (rows.length === 0) return;
  await lockPaymentsTx(
    tx,
    rows.map((r) => r.row.paymentId),
  );
  const seen = await tx.systemEvent.findMany({
    where: {
      correlationId: { in: rows.map((r) => seatShareRowKey(r.row.paymentId)) },
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, correlationId: true, context: true, createdAt: true },
  });
  const events = rows.map(({ row: facts, refunds }) => {
    const row = { ...facts, refundIds: refunds.map((r) => r.id) };
    const correlationId = seatShareRowKey(row.paymentId);
    const firstRow = seen.find((e) => e.correlationId === correlationId);
    const first = firstRow ? firstParkSchema.safeParse(firstRow.context) : null;
    const stored: SeatShareRow =
      firstRow && first?.success
        ? {
            ...row,
            firstCause: first.data.firstCause ?? first.data.cause,
            firstParkedAt:
              first.data.firstParkedAt ?? firstRow.createdAt.toISOString(),
          }
        : row;
    return {
      category: "PAYMENT" as const,
      severity: "WARN" as const,
      message: seatShareRowMessage(stored, {
        refunds,
        bankFigurePaise: row.bankFigurePaise,
        balancePaise: row.balancePaise,
      }),
      context: stored,
      correlationId,
    };
  });
  // One row per payment: the rows replaced go in one statement, the new ones in another.
  if (seen.length > 0) {
    await tx.systemEvent.deleteMany({
      where: { id: { in: seen.map((e) => e.id) } },
    });
  }
  await recordSystemEventsTx(tx, events);
  await holdForPersonsAnswer(
    tx,
    events.map((e) => ({
      paymentId: e.context.paymentId,
      sourceRef: e.correlationId,
      note: PERSON_SIZES_NOTE,
    })),
  );
}

/** A payment's live refunds, the bank's recorded figure and its refundable balance, from one read of it. */
export function paymentMoney(payment: {
  amountPaise: number | bigint;
  refunds: readonly {
    dedupeKey: string | null;
    amountPaise: number | bigint;
    status: string;
    metadata?: unknown;
    id: string;
    createdAt?: Date;
  }[];
  disputes: readonly {
    amountPaise: number | bigint;
    status: string;
    deductedAmountPaise: number | bigint | null;
  }[];
}) {
  const refunds = payment.refunds.map((r) => ({
    id: r.id,
    dedupeKey: r.dedupeKey,
    amountPaise: Number(r.amountPaise),
    status: r.status,
    metadata: r.metadata ?? null,
    createdAt: r.createdAt,
  }));
  const disputes = payment.disputes.map((d) => ({
    amountPaise: Number(d.amountPaise),
    status: d.status,
    deductedAmountPaise:
      d.deductedAmountPaise === null ? null : Number(d.deductedAmountPaise),
  }));
  return {
    refunds,
    bankFigurePaise: disputes
      .filter((d) => !disputeAwaitsFigure(d))
      .reduce((sum, d) => sum + disputeReturnedPaise(d), 0),
    balancePaise: refundableBalancePaise(Number(payment.amountPaise), {
      refunds,
      disputes,
    }),
  };
}

/** The payment's columns {@link paymentMoney} reads, with its live refunds oldest first. */
export const PAYMENT_MONEY_SELECT = {
  id: true,
  amountPaise: true,
  paymentIntent: true,
  refunds: {
    where: { status: { in: LIVE_REFUND_STATUS_LIST } },
    orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
    select: {
      id: true,
      dedupeKey: true,
      amountPaise: true,
      status: true,
      metadata: true,
      createdAt: true,
    },
  },
  disputes: {
    select: { amountPaise: true, status: true, deductedAmountPaise: true },
  },
} satisfies Prisma.PaymentSelect;
