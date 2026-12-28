/** A 1:1 booking parked without a time after a move whose restore could not land: how it is found, and the whole refund its ending owes. */
import {
  OccurrenceCompletionStatus,
  PaymentStatus,
  RescheduleRequestStatus,
  type Prisma,
} from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import {
  stampRefundsOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import { RESCHEDULE_OPEN_STATUSES } from "./transitions";

/** A park nobody resolves is ended this long after the proposal closed. */
export const PARKED_MAX_DAYS = 7;

export const PARK_ENDINGS: RescheduleRequestStatus[] = [
  RescheduleRequestStatus.DECLINED,
  RescheduleRequestStatus.EXPIRED,
];

export const RELEASED_ROW = {
  completionStatus: OccurrenceCompletionStatus.RESCHEDULED,
  deletedAt: null,
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/** Released and never re-placed, with nothing open: a placed, delivered or cancelled row means a human acted. */
export const unplacedAfterMove = (): Prisma.AppointmentWhereInput => ({
  rescheduleRequests: {
    none: { status: { in: [...RESCHEDULE_OPEN_STATUSES] } },
  },
  AND: [
    { occurrences: { none: { isTentative: false, deletedAt: null } } },
    { occurrences: { some: RELEASED_ROW } },
  ],
});

/** The newest failed restore is {@link PARKED_MAX_DAYS} old: a fresher one restarts the clock. */
export function restoreFailedBefore(now: Date): Prisma.AppointmentWhereInput {
  const parkedBefore = new Date(now.getTime() - PARKED_MAX_DAYS * 86_400_000);
  const failed = { status: { in: PARK_ENDINGS }, restoredAt: null };
  return {
    AND: [
      {
        rescheduleRequests: {
          some: { ...failed, resolvedAt: { lt: parkedBefore } },
        },
      },
      {
        rescheduleRequests: {
          none: { ...failed, resolvedAt: { gte: parkedBefore } },
        },
      },
    ],
  };
}

/** Another door's partial refund already holds the payment: this ending waits. */
export class ParkedRefundHeldError extends Error {
  constructor(readonly paymentId: string) {
    super(`payment ${paymentId} already owes a partial refund`);
  }
}

/**
 * Stamps a full-balance refund on every SUCCEEDED payment of the booking, in
 * the ending's commit. A payment already owing the full balance is covered;
 * one owing another door's partial refund rolls the ending back.
 */
export async function stampWholeRefunds(
  tx: Tx,
  appointmentId: string,
  refund: { keyOf: (paymentId: string) => string; reason: string },
): Promise<RefundOwedMarker[]> {
  const payments = await tx.payment.findMany({
    where: {
      appointmentId,
      paymentStatus: PaymentStatus.SUCCEEDED,
      deletedAt: null,
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, refundOwedKey: true, refundOwedPaise: true },
  });
  const markers: RefundOwedMarker[] = [];
  for (const p of payments) {
    if (p.refundOwedKey === null) {
      markers.push({
        paymentId: p.id,
        amountPaise: null,
        key: refund.keyOf(p.id),
        reason: refund.reason,
      });
    } else if (p.refundOwedPaise !== null) {
      throw new ParkedRefundHeldError(p.id);
    }
  }
  if ((await stampRefundsOwed(tx, markers)) !== markers.length) {
    throw new ParkedRefundHeldError(markers[0]?.paymentId ?? "unknown");
  }
  return markers;
}
