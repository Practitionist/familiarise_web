/**
 * An expert's absence confirmed on a plan that had already closed counting the
 * session as held: the learner is refunded that session's share once, less
 * anything already returned for it, under the session's own key
 * (`expertAbsentRefundKey`) through the owed-refund marker. The refund cascade
 * takes it off the plan's earnings like any other refund.
 */
import type { Tx } from "@/lib/prisma";
import { owedBalancePaise } from "@/lib/payments/refundable-balance";
import {
  stampOwedOrHeld,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  EXPERT_ABSENT_REFUND_REASON,
  expertAbsentRefundKey,
} from "./expert-absent-refund";
import { LIVE_REFUND, refundNamesSession } from "./plan-no-show-rules";

export interface LateNoShowRefund {
  /** What this ruling owes the learner across the plan's payments; 0 when nothing is left to return. */
  owedPaise: number;
  /** Markers this commit stamped, for the caller to drive after it; one held by another door's refund is left to ops. */
  markers: RefundOwedMarker[];
}

/** One payment's share of one session, less what already went back for it, capped at what the payment still holds. */
export function lateNoShowRefundPaise(
  payment: {
    amountPaise: number;
    refunds: readonly {
      amountPaise: number;
      status: string;
      dedupeKey: string | null;
    }[];
    disputes: readonly {
      amountPaise: number;
      status: string;
      deductedAmountPaise: number | null;
    }[];
  },
  occurrenceId: string,
  sessionsTotal: number,
): number {
  if (sessionsTotal <= 0 || payment.amountPaise <= 0) return 0;
  const share = Math.floor(payment.amountPaise / sessionsTotal);
  const paidForSession = payment.refunds
    .filter(
      (r) =>
        LIVE_REFUND(r.status) &&
        !!r.dedupeKey &&
        refundNamesSession(r.dedupeKey, occurrenceId),
    )
    .reduce((sum, r) => sum + r.amountPaise, 0);
  return Math.max(
    0,
    Math.min(
      share - paidForSession,
      owedBalancePaise(payment.amountPaise, {
        refunds: [...payment.refunds],
        disputes: [...payment.disputes],
      }),
    ),
  );
}

/** Stamps each payment's refund owed on the ruling's transaction; another door's marker holds the payment for a hand top-up instead. */
export async function oweLateNoShowRefundTx(
  tx: Tx,
  args: { appointmentId: string; occurrenceId: string; sessionsTotal: number },
): Promise<LateNoShowRefund> {
  const payments = await tx.payment.findMany({
    where: {
      appointmentId: args.appointmentId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
    select: {
      id: true,
      amountPaise: true,
      refundOwedKey: true,
      refunds: {
        select: { amountPaise: true, status: true, dedupeKey: true },
      },
      disputes: {
        select: { amountPaise: true, status: true, deductedAmountPaise: true },
      },
    },
  });
  const owed: LateNoShowRefund = { owedPaise: 0, markers: [] };
  for (const payment of payments) {
    const amountPaise = lateNoShowRefundPaise(
      payment,
      args.occurrenceId,
      args.sessionsTotal,
    );
    const key = expertAbsentRefundKey(args.occurrenceId, payment.id);
    if (amountPaise <= 0 || payment.refundOwedKey === key) continue;
    const marker: RefundOwedMarker = {
      paymentId: payment.id,
      amountPaise,
      key,
      reason: EXPERT_ABSENT_REFUND_REASON,
    };
    owed.owedPaise += amountPaise;
    if (!(await stampOwedOrHeld(tx, marker))) owed.markers.push(marker);
  }
  return owed;
}
