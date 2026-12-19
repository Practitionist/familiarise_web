/**
 * The operator's answer to a row that leaves a released seat's or a class end's
 * refund to a person: a refund under a key that names the row's obligation, or
 * "nothing owed" with a reason. Either closes the row; it is kept, never deleted.
 */
import { z } from "zod";

import { SEAT_SHARE_REFUND_KEY_PREFIX } from "@/lib/booking/class-series";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  CLASS_END_UNRECORDED_PREFIX,
  SEAT_SHARE_UNRECORDED_PREFIX,
  UNRECORDED_SHARE_CLOSED_PREFIX,
} from "@/lib/payments/operations/refund-purpose";
import { seatShareRowSchema } from "@/lib/payments/operations/seat-share-row";
import { OpsRefusal } from "./ops-refusal-error";

const LIVE_REFUND_STATUSES = ["PENDING", "SUCCEEDED"] as const;

const classEndRowSchema = z.object({
  paymentId: z.string(),
  classId: z.string(),
  unplacedPaise: z.number(),
});

/** A row as its answer reads it: the payment, the most a hand refund may send for it, and the refund key that names it. */
export type UnrecordedShareRow = {
  id: string;
  paymentId: string;
  /** The row's own figure: the undelivered share, what a late refund's row held, or the class end's unplaced sessions. */
  sharePaise: number;
  refundKey: string;
};

/** Whether a correlation id is one of the two rows a person sizes. */
export const isUnrecordedShareRow = (correlationId: string | null) =>
  !!correlationId &&
  (correlationId.startsWith(SEAT_SHARE_UNRECORDED_PREFIX) ||
    correlationId.startsWith(CLASS_END_UNRECORDED_PREFIX));

export const unrecordedShareClosedKey = (rowId: string) =>
  `${UNRECORDED_SHARE_CLOSED_PREFIX}${rowId}`;

/** The row's facts from its stored event, or null when the event is not such a row or its context does not parse. */
export function unrecordedShareRowOf(e: {
  id: string;
  correlationId: string | null;
  context: unknown;
}): UnrecordedShareRow | null {
  if (e.correlationId?.startsWith(SEAT_SHARE_UNRECORDED_PREFIX)) {
    const row = seatShareRowSchema.safeParse(e.context);
    if (!row.success) return null;
    return {
      id: e.id,
      paymentId: row.data.paymentId,
      sharePaise: row.data.undeliveredPaise ?? row.data.late?.heldPaise ?? 0,
      refundKey: `${SEAT_SHARE_REFUND_KEY_PREFIX}${e.id}:pay:${row.data.paymentId}`,
    };
  }
  if (e.correlationId?.startsWith(CLASS_END_UNRECORDED_PREFIX)) {
    const row = classEndRowSchema.safeParse(e.context);
    if (!row.success) return null;
    return {
      id: e.id,
      paymentId: row.data.paymentId,
      sharePaise: row.data.unplacedPaise,
      // A class-end key the class's own door and every later reader count; never the automatic marker's `class-end:<class>:pay:<payment>`.
      refundKey: `class-end:${row.data.classId}:hand:pay:${row.data.paymentId}`,
    };
  }
  return null;
}

/**
 * The ids of rows already answered: a live refund under the row's key, or a
 * "nothing owed" close. A refund that fails gives its key up, so its row reopens.
 * Two reads, whatever the number of rows.
 */
export async function answeredUnrecordedShares(
  db: PrismaLike,
  rows: readonly UnrecordedShareRow[],
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const refunds = await db.refund.findMany({
    where: {
      dedupeKey: { in: rows.map((r) => r.refundKey) },
      status: { in: [...LIVE_REFUND_STATUSES] },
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
export async function assertNotClosedNothingOwed(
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
      "This row was already answered: nothing owed. Refund from the payment's page if that has changed.",
    );
  }
}

/** Refuses a hand refund while another door's refund is owed on the payment: that refund settles first, from its own row. */
export async function assertNoOwedRefund(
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

/** The most this row's refund may send: its own figure, never more than the payment's refundable balance. */
export function shareRefundCapPaise(
  row: UnrecordedShareRow,
  refundablePaise: number,
): number {
  return Math.max(0, Math.min(row.sharePaise, refundablePaise));
}

/**
 * "Nothing owed": records the operator's decision and closes the row, sending no
 * money. Under the payment's row lock, so a refund reserved under the row's key
 * either committed before (and the row is refused as refunded) or waits for this.
 */
export async function closeUnrecordedShareNothingOwed(
  tx: Tx,
  input: {
    rowId: string;
    paymentId: string;
    initiatedByUserId: string;
    reason: string;
  },
): Promise<{ paymentId: string; alreadyClosed: boolean }> {
  const row = await readUnrecordedShareRow(tx, input);
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${row.paymentId}::uuid FOR UPDATE`;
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
  return { paymentId: row.paymentId, alreadyClosed: false };
}

/** The open rows of a list read: the answered ones dropped. */
export async function openUnrecordedShareEvents<
  E extends { id: string; correlationId: string | null; context: unknown },
>(events: readonly E[], db: PrismaLike = prisma): Promise<E[]> {
  const rows = events.flatMap((e) => unrecordedShareRowOf(e) ?? []);
  const answered = await answeredUnrecordedShares(db, rows);
  return events.filter((e) => !answered.has(e.id));
}
