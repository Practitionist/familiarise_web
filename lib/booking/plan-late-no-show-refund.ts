/**
 * An expert's absence confirmed on a plan that had already closed counting the
 * session as held: the learner is refunded that session's share once, under
 * the session's own key (`expertAbsentRefundKey`) through the owed-refund
 * marker, less what a refund naming the session has already paid. The marker
 * carries the whole share; its drive waits while another refund naming the
 * session is in flight and pays only what is still missing
 * (`driveRefundOwed`). The refund cascade takes it off the plan's earnings like
 * any other refund.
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
import { refundNamesSession } from "./plan-no-show-rules";

export interface LateNoShowRefund {
  /** Something is still owed for the session: by these markers, or another door's held marker. */
  owes: boolean;
  /** Markers this commit stamped, for the caller to drive after it. */
  markers: RefundOwedMarker[];
}

type PaymentRefund = {
  amountPaise: number;
  status: string;
  dedupeKey: string | null;
};

/**
 * What one payment still owes for the session: its share less the refunds naming the session that
 * have succeeded, capped at the balance it would hold if a refund by name still in flight failed.
 */
export function lateNoShowRefundPaise(
  payment: {
    amountPaise: number;
    refunds: readonly PaymentRefund[];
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
  const named = (r: PaymentRefund) =>
    !!r.dedupeKey && refundNamesSession(r.dedupeKey, occurrenceId);
  const paidForSession = payment.refunds
    .filter((r) => named(r) && r.status === "SUCCEEDED")
    .reduce((sum, r) => sum + r.amountPaise, 0);
  const share = Math.floor(payment.amountPaise / sessionsTotal);
  return Math.max(
    0,
    Math.min(
      share - paidForSession,
      owedBalancePaise(payment.amountPaise, {
        refunds: payment.refunds.filter(
          (r) => !(named(r) && r.status === "PENDING"),
        ),
        disputes: [...payment.disputes],
      }),
    ),
  );
}

/** Stamps what each payment owes for the session on the ruling's transaction; another door's marker holds the payment for a hand top-up instead. */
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
  const owed: LateNoShowRefund = { owes: false, markers: [] };
  for (const payment of payments) {
    const key = expertAbsentRefundKey(args.occurrenceId, payment.id);
    // This ruling's own refund is owed, in flight or made: nothing more.
    if (
      payment.refundOwedKey === key ||
      payment.refunds.some((r) => r.dedupeKey === key && r.status !== "FAILED")
    ) {
      continue;
    }
    const due = lateNoShowRefundPaise(
      payment,
      args.occurrenceId,
      args.sessionsTotal,
    );
    if (due <= 0) continue;
    owed.owes = true;
    // The whole share: the drive nets a refund by name.
    const marker: RefundOwedMarker = {
      paymentId: payment.id,
      amountPaise: Math.floor(payment.amountPaise / args.sessionsTotal),
      key,
      reason: EXPERT_ABSENT_REFUND_REASON,
    };
    if (!(await stampOwedOrHeld(tx, marker))) owed.markers.push(marker);
  }
  return owed;
}
