/**
 * An INR capture whose gateway notes name the member-overage rail, on an order no row of ours names, is parked
 * for an operator once, as a booking's is: its cash is held as unapplied and one finding records it.
 */
import { expect, it } from "vitest";
import "./harness-discovery";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { routeCapturedPayment } from "../../../app/api/webhooks/razorpay-dispatch";
import { unappliedCaptureKey } from "../../../lib/payments/webhooks/unapplied-capture";

const token = () => randomUUID().replace(/-/g, "").slice(0, 12);

it("parks a ₹500 overage capture whose order no row names, once, whichever delivery comes again", async () => {
  const orderId = `order_dbtier${token()}`;
  const gatewayPaymentId = `pay_dbtier${token()}`;
  const capture = {
    orderId,
    notes: { type: "overage_member" },
    amountPaise: 50_000,
    currency: "INR",
    gatewayPaymentId,
    method: "upi",
  };

  expect(await routeCapturedPayment(capture)).toBe("parked_unapplied");
  expect(await routeCapturedPayment(capture)).toBe("parked_unapplied");

  const parked = await prisma.parkedCapture.findMany({
    where: { gatewayPaymentId },
    select: { reason: true, currency: true, amountMinor: true },
  });
  expect(parked).toHaveLength(1);
  expect(parked[0]).toMatchObject({
    reason: "NO_MATCHING_ORDER",
    currency: "INR",
    amountMinor: 50_000,
  });
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: unappliedCaptureKey(gatewayPaymentId) },
    }),
  ).toBe(1);
});
