/**
 * `order.paid` carries no payment when the gateway sends it without one. On an order no row of ours names, it
 * has nothing to park: once the capture's own delivery has parked that order's payment, the event is answered
 * as parked, so the stuck-webhook sweep does not re-drive it.
 */
import { expect, it } from "vitest";
import "./harness-discovery";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { routeCapturedPayment } from "../../../app/api/webhooks/razorpay-dispatch";

const token = () => randomUUID().replace(/-/g, "").slice(0, 12);

it("an order.paid with no payment, after its ₹500 capture was parked, is answered as parked and parks nothing more", async () => {
  const orderId = `order_dbtier${token()}`;
  const gatewayPaymentId = `pay_dbtier${token()}`;
  const paid = { orderId, notes: {}, amountPaise: 50_000, currency: "INR" };

  // payment.captured names the payment, so it parks it.
  expect(
    await routeCapturedPayment({ ...paid, gatewayPaymentId, method: "upi" }),
  ).toBe("parked_unapplied");
  // order.paid without a payment entity names only the order.
  expect(await routeCapturedPayment(paid)).toBe("parked_unapplied");

  expect(
    await prisma.parkedCapture.count({ where: { gatewayOrderId: orderId } }),
  ).toBe(1);
});

it("an order.paid with no payment on an order nothing names is still refused, so it waits for the capture", async () => {
  await expect(
    routeCapturedPayment({
      orderId: `order_dbtier${token()}`,
      notes: {},
      amountPaise: 50_000,
      currency: "INR",
    }),
  ).rejects.toThrow(/Payment record not found/);
});
