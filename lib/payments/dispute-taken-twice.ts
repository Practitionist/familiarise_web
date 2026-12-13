/**
 * What the bank took beyond what was left of the sale never falls on the sale or
 * the expert: it is listed once per dispute, on the operator's Refunds list, for a
 * person to recover from the gateway. No ledger account holds money the gateway
 * owes back, so nothing is booked.
 */
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { DISPUTE_FIGURE_MISMATCH_PREFIX } from "@/lib/payments/dispute-status";
import { settledLossPaise } from "@/lib/payments/refundable-balance";
import { formatCurrencyAmount } from "@/utils/formatting";

/** Raises the item for one dispute, in the caller's transaction, unless it is already raised. */
export async function raiseTakenTwice(
  tx: Tx,
  item: {
    disputeRowId: string;
    disputeId: string;
    paymentId: string;
    /** What the bank took on the dispute. */
    lostPaise: number;
    /** What of it the sale could still bear. */
    salePaise: number;
  },
): Promise<void> {
  const takenTwicePaise = item.lostPaise - item.salePaise;
  if (takenTwicePaise <= 0) return;
  const correlationId = `${DISPUTE_FIGURE_MISMATCH_PREFIX}${item.disputeRowId}`;
  const raised = await tx.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (raised) return;
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "PAYMENT",
    severity: "WARN",
    message: `Dispute ${item.disputeId}: the bank took ${formatCurrencyAmount(item.lostPaise, "INR")}, but only ${formatCurrencyAmount(item.salePaise, "INR")} of the sale was left after its refunds and earlier losses. Ask Razorpay to return the other ${formatCurrencyAmount(takenTwicePaise, "INR")}, with proof of the earlier refund or loss.`,
    context: { ...item, takenTwicePaise },
    correlationId,
  });
}

/**
 * A refund that went out after a loss already took the rest of the sale: its own
 * row on the Refunds list, keyed on the dispute and the refund, raised once in
 * the caller's transaction. It never rewrites the dispute's own item.
 */
export async function raiseLateRefund(
  tx: Tx,
  item: {
    disputeRowId: string;
    disputeId: string;
    paymentId: string;
    /** The gateway refund id when there is one, else the refund row id. */
    refundId: string;
    /** The part of the refund over what the sale had left. */
    takenTwicePaise: number;
    message: string;
  },
): Promise<void> {
  if (item.takenTwicePaise <= 0) return;
  const correlationId = `${DISPUTE_FIGURE_MISMATCH_PREFIX}${item.disputeRowId}:${item.refundId}`;
  const raised = await tx.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (raised) return;
  const { message, ...context } = item;
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "PAYMENT",
    severity: "WARN",
    message,
    context,
    correlationId,
  });
}

/** The approved sentence for a refund of ours confirmed after the bank took the rest of the sale. */
export function lateRefundMessage(
  disputeId: string,
  refundId: string,
  takenTwicePaise: number,
): string {
  const amount = formatCurrencyAmount(takenTwicePaise, "INR");
  return `Dispute ${disputeId}: refund ${refundId} of ${amount} went out after the bank had already taken the rest of the sale, so the customer has that ${amount} twice. Ask Razorpay to return it, with proof of the refund and of the dispute.`;
}

/** The latest of a payment's disputes that took money off the sale, or null. */
export function latestLoss<
  D extends {
    status: string;
    amountPaise: number;
    deductedAmountPaise?: number | null;
    decidedAt?: Date | null;
  },
>(disputes: D[]): D | null {
  return disputes
    .filter((d) => settledLossPaise(d) > 0)
    .reduce<D | null>(
      (latest, d) =>
        !latest ||
        (d.decidedAt?.getTime() ?? 0) > (latest.decidedAt?.getTime() ?? 0)
          ? d
          : latest,
      null,
    );
}
