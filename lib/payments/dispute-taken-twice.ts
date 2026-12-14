/**
 * Money taken twice on a payment is what its succeeded refunds and settled losses
 * took beyond the payment amount, counted from settled rows only. Each rupee of it
 * is listed once, on the operator's Refunds list, against the event that crossed
 * the line: the dispute when its loss lands, or the refund when it succeeds. What
 * a lost dispute took beyond its disputed amount is listed the same way. No
 * ledger account holds money the gateway owes back, so nothing is booked.
 */
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { DISPUTE_FIGURE_MISMATCH_PREFIX } from "@/lib/payments/dispute-status";
import { settledLossPaise } from "@/lib/payments/refundable-balance";
import { refundMetadataSchema } from "@/schemas/refund-metadata";
import { formatCurrencyAmount } from "@/utils/formatting";

/** A refund as the gateway paid it: the row's amount, or the whole gateway refund when only part was booked. */
export function gatewayRefundPaise(refund: {
  amountPaise: number;
  metadata?: unknown;
}): number {
  const meta = refundMetadataSchema.safeParse(refund.metadata ?? {});
  return (
    (meta.success ? meta.data.gatewayAmountPaise : undefined) ??
    refund.amountPaise
  );
}

/**
 * What a payment's settled facts have taken off it so far: refunds that succeeded
 * and cascaded, at what the gateway paid, and every settled loss at its figure.
 * A pending refund, and a dispute still waiting for its figure, count nothing.
 */
export function takenOffPaise(
  payment: {
    refunds: Array<{
      id: string;
      status: string;
      amountPaise: number;
      cascadedAt?: Date | null;
      deletedAt?: Date | null;
      metadata?: unknown;
    }>;
    disputes: Array<{
      id?: string;
      status: string;
      amountPaise: number;
      deductedAmountPaise?: number | null;
      decidedAt?: Date | null;
    }>;
  },
  except: { refundRowId?: string; disputeRowId?: string } = {},
): number {
  const refunded = payment.refunds
    .filter(
      (r) =>
        r.id !== except.refundRowId &&
        r.status === "SUCCEEDED" &&
        (r.cascadedAt ?? null) !== null &&
        (r.deletedAt ?? null) === null,
    )
    .reduce((total, r) => total + gatewayRefundPaise(r), 0);
  const lost = payment.disputes
    .filter((d) => d.id === undefined || d.id !== except.disputeRowId)
    .reduce((total, d) => total + settledLossPaise(d), 0);
  return refunded + lost;
}

/** How much of an event of `paise` the sale can still bear after `takenBeforePaise`, and how much is taken twice. */
export function splitOnSale(
  paymentPaise: number,
  takenBeforePaise: number,
  paise: number,
): { appliedPaise: number; takenTwicePaise: number } {
  const before = Math.min(paymentPaise, takenBeforePaise);
  const appliedPaise = Math.min(paymentPaise, before + paise) - before;
  return { appliedPaise, takenTwicePaise: paise - appliedPaise };
}

/** Writes one Refunds-list item under `correlationId`, in the caller's transaction, unless it is already raised. */
async function raiseOnce(
  tx: Tx,
  correlationId: string,
  message: string,
  context: Record<string, string | number>,
): Promise<void> {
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
    message,
    context,
    correlationId,
  });
}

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
  await raiseOnce(
    tx,
    `${DISPUTE_FIGURE_MISMATCH_PREFIX}${item.disputeRowId}`,
    `Dispute ${item.disputeId}: the bank took ${formatCurrencyAmount(item.lostPaise, "INR")}, but only ${formatCurrencyAmount(item.salePaise, "INR")} of the sale was left after its refunds and earlier losses. Ask Razorpay to return the other ${formatCurrencyAmount(takenTwicePaise, "INR")}, with proof of the earlier refund or loss.`,
    { ...item, takenTwicePaise },
  );
}

/**
 * A refund that went out after a loss already took the rest of the sale: its own
 * row on the Refunds list, keyed on the payment and the refund, raised once in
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
  const { message, ...context } = item;
  // Keyed on the payment and the refund, never on the loss, so a redelivery after a later loss finds it.
  await raiseOnce(
    tx,
    `${DISPUTE_FIGURE_MISMATCH_PREFIX}${item.paymentId}:${item.refundId}`,
    message,
    context,
  );
}

/**
 * What the bank took on a lost dispute beyond the disputed amount: no record
 * books it, so it is its own row on the Refunds list, keyed on the payment and
 * the dispute and raised once in the caller's transaction.
 */
export async function raiseOverDeduction(
  tx: Tx,
  item: {
    disputeRowId: string;
    disputeId: string;
    paymentId: string;
    /** What the gateway reported deducted. */
    deductedPaise: number;
    disputedPaise: number;
  },
): Promise<void> {
  const overDeductedPaise = item.deductedPaise - item.disputedPaise;
  if (overDeductedPaise <= 0) return;
  // Wording pending the owner's approval.
  await raiseOnce(
    tx,
    `${DISPUTE_FIGURE_MISMATCH_PREFIX}${item.paymentId}:${item.disputeId}`,
    `Dispute ${item.disputeId}: the bank took ${formatCurrencyAmount(item.deductedPaise, "INR")} on a dispute for ${formatCurrencyAmount(item.disputedPaise, "INR")}, so ${formatCurrencyAmount(overDeductedPaise, "INR")} went out that the dispute does not cover. Ask Razorpay to return it, with proof of the disputed amount.`,
    { ...item, overDeductedPaise },
  );
}

/** The approved sentence for a refund, ours or found at the gateway, whose part over the sale was taken twice. */
export function lateRefundMessage(
  disputeId: string,
  refundId: string,
  takenTwicePaise: number,
): string {
  const amount = formatCurrencyAmount(takenTwicePaise, "INR");
  return `Dispute ${disputeId}: ${amount} of refund ${refundId} went out after the bank had already taken the rest of the sale, so the customer has that ${amount} twice. Ask Razorpay to return it, with proof of the refund and of the dispute.`;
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
