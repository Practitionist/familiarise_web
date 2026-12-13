/**
 * What the bank took beyond what was left of the sale never falls on the sale or
 * the expert: it is listed once per dispute, on the operator's Refunds list, for a
 * person to recover from the gateway. No ledger account holds money the gateway
 * owes back, so nothing is booked.
 */
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { DISPUTE_FIGURE_MISMATCH_PREFIX } from "@/lib/payments/dispute-status";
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
