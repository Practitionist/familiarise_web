import type { ParkedCaptureReason } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { postUnappliedCaptureReceipt } from "@/lib/payments/ledger/unapplied-receipts";
import { MANUAL_RECOVERY_PREFIX } from "@/lib/payments/webhooks/auto-refund-marker";
import {
  formatCurrencyAmount,
  formatCurrencyAmountBare,
} from "@/utils/formatting";

/** Every booking order is minted in INR, so only an INR capture can pay for one. */
export const BOOKING_CAPTURE_CURRENCY = "INR";

/** A capture's currency, upper-cased; a door that could not read one passes none, which counts as INR. */
export const captureCurrencyOf = (currency: string | undefined): string =>
  currency === undefined ? BOOKING_CAPTURE_CURRENCY : currency.toUpperCase();

/** A parked capture's one operator finding is keyed on its gateway payment id. */
export const UNAPPLIED_CAPTURE_PREFIX = "unapplied-capture:";

export const unappliedCaptureKey = (gatewayPaymentId: string): string =>
  `${UNAPPLIED_CAPTURE_PREFIX}${gatewayPaymentId}`;

/** A booking order whose capture was not in INR; its money stays parked while its hold lapses on its own clock. */
export const NOT_INR_CAPTURE_MARKER = `${MANUAL_RECOVERY_PREFIX} NOT_INR_CAPTURE_PARKED`;

/** What parking did with a capture: its INR cash posted to UNAPPLIED_RECEIPTS, or kept off the INR ledger. */
export type ParkedCaptureOutcome = "parked_unapplied" | "parked_not_inr";

export const isParkedOutcome = (
  outcome: unknown,
): outcome is ParkedCaptureOutcome =>
  outcome === "parked_unapplied" || outcome === "parked_not_inr";

/** True once this gateway payment's capture has its ParkedCapture row. */
export async function isCaptureParked(
  tx: Tx,
  gatewayPaymentId: string,
): Promise<boolean> {
  const found = await tx.parkedCapture.findUnique({
    where: { gatewayPaymentId },
    select: { id: true },
  });
  return found !== null;
}

export const isParkedNotInrCapture = (
  description: string | null | undefined,
): boolean => description?.startsWith(NOT_INR_CAPTURE_MARKER) ?? false;

/** What Stuck work says of each parked capture. */
export const UNAPPLIED_CAPTURE_STATE: Readonly<
  Record<ParkedCaptureReason, string>
> = {
  NO_MATCHING_ORDER: "No order matches this capture",
  NOT_INR: "Captured in a currency other than INR",
};

/** An amount in its own currency, e.g. "₹500.00" or "USD 6.00"; a code no formatter accepts reads as minor units. */
export function capturedAmountText(amount: number, currency: string): string {
  if (currency === BOOKING_CAPTURE_CURRENCY) {
    return formatCurrencyAmount(amount, currency);
  }
  try {
    return `${currency.toUpperCase()} ${formatCurrencyAmountBare(amount, currency)}`;
  } catch {
    return `${amount} minor units of ${JSON.stringify(currency)}`;
  }
}

/**
 * Parks a capture no booking can take, once per gateway payment and never refunded by itself: an INR capture's
 * cash goes to UNAPPLIED_RECEIPTS, its ParkedCapture row holds it for the operator's refund to source, one PAYMENT
 * finding records it, and its unconfirmed order row leaves the reconcile pass.
 */
export async function parkUnappliedCapture(
  tx: Tx,
  capture: {
    gatewayPaymentId: string;
    orderId: string;
    /** In the minor units of `currency`. */
    amount: number;
    currency: string;
    /** The booking order the capture names; null when no row names it. */
    order: { id: string; description: string | null } | null;
  },
): Promise<ParkedCaptureOutcome> {
  const { gatewayPaymentId, amount, currency, order } = capture;
  const reason: ParkedCaptureReason = order ? "NOT_INR" : "NO_MATCHING_ORDER";
  // The ledger holds INR paise only; a foreign capture's INR value is not known here.
  if (currency === BOOKING_CAPTURE_CURRENCY) {
    await postUnappliedCaptureReceipt(tx, {
      gatewayPaymentId,
      capturedPaise: amount,
    });
  }
  if (order) {
    const was = order.description ? ` Was: ${order.description}` : "";
    // Reconcile's cohorts exclude the marker; the abandoned sweep still lapses the hold on its clock.
    await tx.payment.updateMany({
      where: {
        id: order.id,
        paymentStatus: { not: "SUCCEEDED" },
        OR: [
          { description: null },
          { NOT: { description: { startsWith: MANUAL_RECOVERY_PREFIX } } },
        ],
      },
      data: {
        description: `${NOT_INR_CAPTURE_MARKER}; capture ${gatewayPaymentId} was taken in ${currency}, not INR; parked for an operator, booking not confirmed.${was}`,
      },
    });
  }
  const outcome: ParkedCaptureOutcome =
    currency === BOOKING_CAPTURE_CURRENCY
      ? "parked_unapplied"
      : "parked_not_inr";
  const { count } = await tx.parkedCapture.createMany({
    data: [
      {
        gatewayPaymentId,
        gatewayOrderId: capture.orderId,
        paymentId: order?.id ?? null,
        reason,
        currency,
        amountMinor: BigInt(amount),
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) return outcome;
  // A capture parked before its row existed already has its finding.
  const recorded = await tx.systemEvent.findFirst({
    where: { correlationId: unappliedCaptureKey(gatewayPaymentId) },
    select: { id: true },
  });
  if (recorded) return outcome;
  const why = order
    ? `was taken in ${currency}, not INR, on booking payment ${order.id}`
    : "matches no booking order";
  const parked =
    currency === BOOKING_CAPTURE_CURRENCY
      ? "parked in UNAPPLIED_RECEIPTS"
      : "not posted to the INR ledger";
  await recordSystemEvent({
    db: tx,
    category: "PAYMENT",
    severity: "ERROR",
    message: `GATEWAY_CAPTURE_UNAPPLIED: ${capturedAmountText(amount, currency)} captured as ${gatewayPaymentId} on order ${capture.orderId || "(none)"} ${why}; ${parked}. Refund it to source from Stuck work.`,
    correlationId: unappliedCaptureKey(gatewayPaymentId),
    context: {
      gatewayPaymentId,
      orderId: capture.orderId,
      paymentId: order?.id ?? null,
      amount,
      currency,
      reason,
    },
  });
  return outcome;
}
