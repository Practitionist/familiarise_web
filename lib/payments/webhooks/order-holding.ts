import prisma from "@/lib/prisma";
import {
  readRazorpayOrderHolding,
  type RazorpayOrderHolding,
} from "@/lib/payments/core/razorpay";
import {
  ForeignCaptureError,
  SETTLEMENT_CURRENCY,
  type ForeignCapture,
} from "@/lib/payments/validation/currency-guards";
import { parkUnappliedCapture } from "@/lib/payments/webhooks/unapplied-capture";

/**
 * What an order holds, for a recovery whose webhook was lost or has not come yet: every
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

/**
 * For a recovery that lists an order's captures itself: the one to apply, which is the first in INR, else the
 * first, parked by the rail it is routed to. Every other capture not in INR is parked here.
 */
export async function captureToApply<
  C extends { id: string; amount: number; currency?: string },
>(orderId: string, captures: readonly C[]): Promise<C | undefined> {
  // An absent code reads as INR, as the capture handlers read it.
  const codeOf = (c: C) =>
    c.currency?.trim().toUpperCase() ?? SETTLEMENT_CURRENCY;
  const applied =
    captures.find((c) => codeOf(c) === SETTLEMENT_CURRENCY) ?? captures[0];
  const foreign = captures
    .filter((c) => c !== applied && codeOf(c) !== SETTLEMENT_CURRENCY)
    .map((c) => ({ paymentId: c.id, amount: c.amount, currency: codeOf(c) }));
  if (foreign.length > 0) await parkForeign(orderId, foreign);
  return applied;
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
