/**
 * OPERATOR holds over every unpaid earning of one payment, expert and
 * organisation, keyed on the ops item a person answers: they end only when
 * that item is answered, never through the plain release door.
 */
import { EarningsHoldReason, EarningStatus } from "@prisma/client";

import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import type { Tx } from "@/lib/prisma";
import {
  cancelOpenPayoutsForPayment,
  cancelOpenPayoutsForPayments,
} from "./cancel-open-payouts";
import { lockPayoutsOf } from "./unsent-payout";
import {
  EarningsHoldRaceError,
  HOLDABLE_EARNING_STATUSES,
  placeHoldPerEarning,
  releaseEarningsHolds,
} from "./earnings-holds";

/** One payment's earnings and the ops item that holds them. */
export type PaymentHold = {
  paymentId: string;
  sourceRef: string;
  note: string;
};

/**
 * Locks the payments' rows in one statement, in id order. A door that writes an
 * item a person answers, and the door that answers it, take this lock before
 * they read, so an answer never ends the hold of an item it did not see.
 */
export async function lockPaymentsTx(
  tx: Tx,
  paymentIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(paymentIds)];
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
}

/**
 * Before a refund is reserved or takes a payment's shares: every payout of it whose send has not started is
 * cancelled, so no share is taken from under a payout. The pending refund keeps them out of the next batch.
 */
export async function stopPayoutsForRefundTx(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  await lockPaymentsTx(tx, [paymentId]);
  await cancelOpenPayoutsForPayment(
    tx,
    paymentId,
    "Cancelled: a linked payment is being refunded",
  );
}

/** The payments' earnings in these statuses, by side; one statement at a time, as a transaction runs. */
async function earningsOf(
  tx: Tx,
  paymentIds: readonly string[],
  statuses: EarningStatus[],
) {
  const args = {
    where: {
      paymentId: { in: [...new Set(paymentIds)] },
      status: { in: statuses },
    },
    select: { id: true, paymentId: true },
  };
  return {
    expert: await tx.expertEarnings.findMany(args),
    org: await tx.organizationEarnings.findMany(args),
  };
}

/**
 * Freezes each payment's unpaid earnings under its item's key, one hold a
 * payment, in a fixed number of statements whatever their count; a replay
 * finds its own hold. A row that keeps moving refuses with a retryable 409 and
 * rolls the door back: no earning is ever left HELD without an active hold.
 */
export async function holdPaymentEarnings(
  tx: Tx,
  holds: readonly PaymentHold[],
): Promise<void> {
  const byPayment = new Map(holds.map((h) => [h.paymentId, h]));
  const earnings = await earningsOf(
    tx,
    [...byPayment.keys()],
    [...HOLDABLE_EARNING_STATUSES, EarningStatus.HELD],
  );
  const keyed = (rows: readonly { id: string; paymentId: string }[]) =>
    new Map(
      rows.flatMap(({ id, paymentId }) => {
        const hold = byPayment.get(paymentId);
        return hold
          ? [[id, { sourceRef: hold.sourceRef, note: hold.note }] as const]
          : [];
      }),
    );
  const { OPERATOR } = EarningsHoldReason;
  try {
    await placeHoldPerEarning(tx, "expert", keyed(earnings.expert), OPERATOR);
    await placeHoldPerEarning(tx, "org", keyed(earnings.org), OPERATOR);
  } catch (err) {
    if (err instanceof EarningsHoldRaceError) {
      throw new BookingRuleError(
        "PAYMENT_BUSY",
        "Another update is in progress on this payment — try again.",
      );
    }
    throw err;
  }
}

/** A no-op write on the payments' batched earnings: a send that locks them and read no item yet aborts and reads again (`lockEarningsForSend`). */
async function touchBatchedEarnings(
  tx: Tx,
  paymentIds: readonly string[],
): Promise<void> {
  const where = {
    paymentId: { in: [...new Set(paymentIds)] },
    status: EarningStatus.BATCHED,
  };
  await tx.expertEarnings.updateMany({
    where,
    data: { expertSharePaise: { increment: 0 } },
  });
  await tx.organizationEarnings.updateMany({
    where,
    data: { orgSharePaise: { increment: 0 } },
  });
}

/**
 * Holds the earnings of payments whose refund a person sizes, in the commit
 * that writes the item. An earning in a payout whose send has not started leaves
 * it, claimed or not; the hold comes first, so no batch can claim a ready
 * earning once the payouts are read.
 */
export async function holdForPersonsAnswer(
  tx: Tx,
  holds: readonly PaymentHold[],
): Promise<void> {
  if (holds.length === 0) return;
  // Payouts first, then their earnings: the one lock order.
  await lockPayoutsOf(
    tx,
    holds.map((h) => h.paymentId),
  );
  await holdPaymentEarnings(tx, holds);
  await touchBatchedEarnings(
    tx,
    holds.map((h) => h.paymentId),
  );
  const cancelled = await cancelOpenPayoutsForPayments(
    tx,
    holds.map((h) => h.paymentId),
    "Cancelled: a refund on a linked payment waits for a person",
  );
  if (cancelled.expert.length + cancelled.org.length > 0) {
    await holdPaymentEarnings(tx, holds);
  }
}

/** Ends the holds under these keys on the payments' earnings, and no other hold; answers the earnings released. */
export async function releasePaymentHolds(
  tx: Tx,
  paymentIds: readonly string[],
  sourceRefs: readonly string[],
  releasedById: string | null,
): Promise<string[]> {
  if (sourceRefs.length === 0) return [];
  // A fully reversed earning can still carry the hold; releasing it leaves the earning's status alone.
  const held = await earningsOf(tx, paymentIds, Object.values(EarningStatus));
  const match = { reasons: [EarningsHoldReason.OPERATOR], sourceRefs };
  const opts = { releasedById };
  const expert = await releaseEarningsHolds(
    tx,
    "expert",
    held.expert.map((r) => r.id),
    match,
    opts,
  );
  const org = await releaseEarningsHolds(
    tx,
    "org",
    held.org.map((r) => r.id),
    match,
    opts,
  );
  return [...expert.released, ...org.released];
}
