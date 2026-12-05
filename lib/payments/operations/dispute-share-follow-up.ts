/**
 * A seat a lost dispute ended is owed its undelivered share under the
 * dispute's key. When an incident's owed refund held the payment at the
 * verdict, that share was recorded as a held top-up instead (one marker per
 * payment); once the payment owes nothing else, the refund sweep stamps it
 * under the dispute's key at what the top-up still owes, and drives it on its
 * next run, so the incident and the dispute are each refunded under their own
 * key. A share recorded more than OWED_HELD_WINDOW_DAYS ago is left to the
 * operator's row, which then offers the hand refund.
 */
import { PaymentStatus, Prisma, RefundStatus } from "@prisma/client";

import prisma, { type PrismaLike } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  followedDisputeShareKey,
  OWED_HELD_WINDOW_DAYS,
  topUpStatuses,
  type TopUpStatus,
} from "@/lib/backoffice/needs-human";
import { DISPUTE_LOST_KEY_PREFIX } from "@/lib/booking/class-series";
import { OWED_ALREADY_HELD_PREFIX } from "@/lib/payments/operations/top-up-record";
import { DISPUTE_LOST_REFUND_REASON } from "@/lib/payments/refund-reasons";
import { stampRefundOwed } from "./refund-owed";

/**
 * Payments that may hold such a share: no marker, a dispute decided against
 * the platform with a figure, written inside the follow-up window (the verdict
 * records the share in the transaction that writes the dispute), and no refund
 * under a dispute's key or still in flight.
 */
function candidateWhere(now: Date): Prisma.PaymentWhereInput {
  return {
    refundOwedKey: null,
    paymentStatus: PaymentStatus.SUCCEEDED,
    deletedAt: null,
    disputes: {
      some: {
        deductedAmountPaise: { gt: 0 },
        updatedAt: {
          gte: new Date(now.getTime() - OWED_HELD_WINDOW_DAYS * 86_400_000),
        },
      },
    },
    refunds: {
      none: {
        OR: [
          { status: RefundStatus.PENDING },
          { dedupeKey: { startsWith: DISPUTE_LOST_KEY_PREFIX } },
        ],
      },
    },
  };
}

/** The shares still owed and still followed on the candidate payments, read on `db`. */
async function sharesDue(db: PrismaLike, now: Date): Promise<TopUpStatus[]> {
  const payments = await db.payment.findMany({
    where: candidateWhere(now),
    select: {
      id: true,
      disputes: {
        where: { deductedAmountPaise: { gt: 0 } },
        select: { id: true },
      },
    },
  });
  const refs = new Set(
    payments.flatMap((p) =>
      p.disputes.map(
        (d) =>
          `${OWED_ALREADY_HELD_PREFIX}${p.id}:${DISPUTE_LOST_KEY_PREFIX}${d.id}:pay:${p.id}`,
      ),
    ),
  );
  if (refs.size === 0) return [];
  const statuses = await topUpStatuses(
    db,
    payments.map((p) => p.id),
  );
  return [...statuses.values()].filter(
    (s) =>
      refs.has(s.ref) &&
      s.owed > 0 &&
      !s.awaitsFigure &&
      followedDisputeShareKey(s, now) !== null,
  );
}

/** True while a dispute's share recorded behind an incident's refund is still owed and due a stamp. */
export async function hasDisputeShareToStamp(
  db: PrismaLike,
  now: Date,
): Promise<boolean> {
  return (await sharesDue(db, now)).length > 0;
}

/**
 * Stamps every dispute share that waited behind an incident's refund and is
 * still owed, once its payment owes nothing else, until the run's deadline.
 * Answers how many were stamped.
 */
export async function stampDisputeSharesAfterIncidents(
  now: Date,
  outOfTime: () => boolean,
): Promise<number> {
  let stamped = 0;
  for (const status of await sharesDue(prisma, now)) {
    if (outOfTime()) break;
    if (await stampShare(status.ref, status.paymentId, now)) stamped += 1;
  }
  return stamped;
}

/** Re-reads the top-up where it stamps, so a refund or a marker that landed since wins. */
function stampShare(
  ref: string,
  paymentId: string,
  now: Date,
): Promise<boolean> {
  return withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const status = (await topUpStatuses(tx, [paymentId])).get(ref);
        const key = status ? followedDisputeShareKey(status, now) : null;
        // While another dispute's figure is awaited the balance is a stand-in: the share is stamped once that figure is recorded.
        if (!status || !key || status.owed <= 0 || status.awaitsFigure)
          return false;
        const prior = await tx.refund.findUnique({
          where: { dedupeKey: key },
          select: { id: true },
        });
        if (prior) return false;
        return stampRefundOwed(tx, {
          paymentId,
          amountPaise: status.owed,
          key,
          reason: DISPUTE_LOST_REFUND_REASON,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}
