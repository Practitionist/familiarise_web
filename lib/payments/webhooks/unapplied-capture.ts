import { z } from "zod";
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { postUnappliedCaptureReceipt } from "@/lib/payments/ledger/unapplied-receipts";
import { formatCurrencyAmount } from "@/utils/formatting";

/** A parked capture's one operator finding is keyed on its gateway payment id. */
export const UNAPPLIED_CAPTURE_PREFIX = "unapplied-capture:";

export const unappliedCaptureKey = (gatewayPaymentId: string): string =>
  `${UNAPPLIED_CAPTURE_PREFIX}${gatewayPaymentId}`;

const UNAPPLIED_CAPTURE_REASONS = ["NO_MATCHING_ORDER"] as const;
export type UnappliedCaptureReason = (typeof UNAPPLIED_CAPTURE_REASONS)[number];

/** What Stuck work says of each parked capture. */
export const UNAPPLIED_CAPTURE_STATE: Readonly<
  Record<UnappliedCaptureReason, string>
> = {
  NO_MATCHING_ORDER: "No order matches this capture",
};

/** The finding's stored context, as Stuck work reads it back. */
export const unappliedCaptureFindingSchema = z.object({
  reason: z.enum(UNAPPLIED_CAPTURE_REASONS),
});

/**
 * Parks a capture no booking can take, once per gateway payment and never refunded: its cash goes to
 * UNAPPLIED_RECEIPTS and one PAYMENT finding names it. A repeat for the same payment writes nothing.
 */
export async function parkUnappliedCapture(
  tx: Tx,
  capture: {
    gatewayPaymentId: string;
    orderId: string;
    capturedPaise: number;
    reason: UnappliedCaptureReason;
  },
): Promise<void> {
  const correlationId = unappliedCaptureKey(capture.gatewayPaymentId);
  await postUnappliedCaptureReceipt(tx, {
    gatewayPaymentId: capture.gatewayPaymentId,
    capturedPaise: capture.capturedPaise,
  });
  const found = await tx.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (found) return;
  await recordSystemEvent({
    db: tx,
    category: "PAYMENT",
    severity: "ERROR",
    message: `GATEWAY_CAPTURE_UNAPPLIED: ${formatCurrencyAmount(capture.capturedPaise, "INR")} captured as ${capture.gatewayPaymentId} on order ${capture.orderId || "(none)"} matches no booking order; parked in UNAPPLIED_RECEIPTS for an operator to apply or refund`,
    correlationId,
    context: {
      gatewayPaymentId: capture.gatewayPaymentId,
      orderId: capture.orderId,
      amount: capture.capturedPaise,
      currency: "INR",
      reason: capture.reason,
    },
  });
}
