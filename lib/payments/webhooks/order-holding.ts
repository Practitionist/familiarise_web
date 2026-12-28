import prisma from "@/lib/prisma";
import {
  readRazorpayOrderHolding,
  type RazorpayOrderHolding,
} from "@/lib/payments/core/razorpay";
import {
  ForeignCaptureError,
  type ForeignCapture,
} from "@/lib/payments/validation/currency-guards";
import { parkUnappliedCapture } from "@/lib/payments/webhooks/unapplied-capture";

/**
 * What a top-up, invoice or standalone-sale order holds, for a recovery whose webhook was lost: every
 * capture not in INR is parked as the webhook parks it, and `foreign_parked` says it held no other money.
 */
export async function readHoldingParkingForeign(
  orderId: string,
  timeoutMs?: number,
): Promise<RazorpayOrderHolding | { kind: "foreign_parked" }> {
  let holding: RazorpayOrderHolding;
  try {
    holding = await readRazorpayOrderHolding(orderId, timeoutMs);
  } catch (error) {
    if (!(error instanceof ForeignCaptureError)) throw error;
    await parkForeign(orderId, error.captures);
    return { kind: "foreign_parked" };
  }
  if (holding.kind === "captured" && holding.foreign) {
    await parkForeign(orderId, holding.foreign);
  }
  return holding;
}

async function parkForeign(
  orderId: string,
  captures: readonly ForeignCapture[],
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    for (const { paymentId, amount, currency } of captures) {
      await parkUnappliedCapture(tx, {
        gatewayPaymentId: paymentId,
        orderId,
        amount,
        currency,
        order: null,
        reason: "NOT_INR",
      });
    }
  });
}
