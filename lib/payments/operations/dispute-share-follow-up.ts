/**
 * A seat a lost dispute ended is owed its undelivered share under the
 * dispute's key. When an incident's owed refund held the payment at the
 * verdict, that share was recorded as a held top-up instead (one marker per
 * payment); once the payment owes nothing else, the refund sweep stamps it
 * under the dispute's key at what the top-up still owes, so the incident and
 * the dispute are each refunded under their own key.
 */
import { PaymentStatus, Prisma, RefundStatus } from "@prisma/client";

import prisma, { type PrismaLike } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  incidentHeldDisputeShareKey,
  OWED_HELD_WINDOW_DAYS,
  topUpStatuses,
} from "@/lib/backoffice/needs-human";
import { DISPUTE_LOST_KEY_PREFIX } from "@/lib/booking/class-series";
import { OWED_ALREADY_HELD_PREFIX } from "@/lib/payments/payouts/earnings-holds";
import { DISPUTE_LOST_REFUND_REASON } from "@/lib/payments/refund-reasons";
import { stampRefundOwed } from "./refund-owed";

/**
 * Payments that may hold such a share: no marker, a dispute decided against
 * the platform with a figure inside the top-up window, and no refund under a
 * dispute's key or still in flight.
 */
function candidateWhere(now: Date): Prisma.PaymentWhereInput {
  return {
    refundOwedKey: null,
    paymentStatus: PaymentStatus.SUCCEEDED,
    deletedAt: null,
    disputes: {
      some: {
        deductedAmountPaise: { gt: 0 },
        decidedAt: {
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

/** The held top-up's ids on each candidate payment, one per dispute decided against it. */
async function heldShareRefs(
  db: PrismaLike,
  now: Date,
): Promise<{ paymentIds: string[]; refs: string[] }> {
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
  return {
    paymentIds: payments.map((p) => p.id),
    refs: payments.flatMap((p) =>
      p.disputes.map(
        (d) =>
          `${OWED_ALREADY_HELD_PREFIX}${p.id}:${DISPUTE_LOST_KEY_PREFIX}${d.id}:pay:${p.id}`,
      ),
    ),
  };
}

/** True while a dispute's share recorded behind an incident's refund may be due a stamp. */
export async function hasDisputeShareToStamp(
  db: PrismaLike,
  now: Date,
): Promise<boolean> {
  const { refs } = await heldShareRefs(db, now);
  if (refs.length === 0) return false;
  const event = await db.systemEvent.findFirst({
    where: { correlationId: { in: refs } },
    select: { id: true },
  });
  return event !== null;
}

/**
 * Stamps every dispute share that waited behind an incident's refund and is
 * still owed, once its payment owes nothing else. Answers how many were stamped.
 */
export async function stampDisputeSharesAfterIncidents(
  now: Date,
): Promise<number> {
  const { paymentIds, refs } = await heldShareRefs(prisma, now);
  if (refs.length === 0) return 0;
  const wanted = new Set(refs);
  const statuses = await topUpStatuses(prisma, paymentIds);
  let stamped = 0;
  for (const status of statuses.values()) {
    if (!wanted.has(status.ref) || status.owed <= 0) continue;
    if (!incidentHeldDisputeShareKey(status)) continue;
    if (await stampShare(status.ref, status.paymentId)) stamped += 1;
  }
  return stamped;
}

/** Re-reads the top-up where it stamps, so a refund or a marker that landed since wins. */
function stampShare(ref: string, paymentId: string): Promise<boolean> {
  return withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const status = (await topUpStatuses(tx, [paymentId])).get(ref);
        const key = status ? incidentHeldDisputeShareKey(status) : null;
        if (!status || !key || status.owed <= 0) return false;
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
