/**
 * A capture on an order none of our rows names is parked once for a person, on real Postgres, whichever rail its
 * notes claim; the order-level event of the same payment is then done too, in either order of arrival.
 */
import { expect, it } from "vitest";
import "./harness-discovery";
import { randomUUID } from "node:crypto";
import { uncreditedTopUpWhere } from "../../../lib/backoffice/queue-predicates";
import prisma from "../../../lib/prisma";
import { routeCapturedPayment } from "../../../app/api/webhooks/razorpay-dispatch";

const short = () => randomUUID().replace(/-/g, "").slice(0, 12);
const order = () => ({
  orderId: `order_dbtier${short()}`,
  gatewayPaymentId: `pay_dbtier${short()}`,
});
const parked = (gatewayPaymentId: string) =>
  prisma.parkedCapture.findUnique({
    where: { gatewayPaymentId },
    select: { reason: true, amountMinor: true, status: true },
  });

it("a member's extra charge whose payment row is gone is parked, never dropped", async () => {
  const { orderId, gatewayPaymentId } = order();
  const capture = () =>
    routeCapturedPayment({
      orderId,
      gatewayPaymentId,
      notes: { type: "overage_member" },
      amountPaise: 335_400,
      currency: "INR",
    });
  expect(await capture()).toBe("parked_unapplied");
  expect(await capture()).toBe("parked_unapplied");
  expect(await parked(gatewayPaymentId)).toMatchObject({
    reason: "NO_MATCHING_ORDER",
    amountMinor: 335_400,
    status: "OPEN",
  });
});

it("an order.paid that names no payment waits for its capture to be parked, and is then done", async () => {
  const { orderId, gatewayPaymentId } = order();
  const paid = { orderId, notes: {}, currency: "INR" };
  await expect(routeCapturedPayment(paid)).rejects.toThrow(
    "Payment record not found",
  );
  await routeCapturedPayment({
    ...paid,
    gatewayPaymentId,
    amountPaise: 50_000,
  });
  expect(await routeCapturedPayment(paid)).toBe("parked_unapplied");
});

it("a product payment whose purchase is gone and whose buyer nobody can name is parked", async () => {
  const { orderId, gatewayPaymentId } = order();
  const outcome = await routeCapturedPayment({
    orderId,
    gatewayPaymentId,
    notes: { type: "digital_product_purchase" },
    amountPaise: 49_900,
    currency: "INR",
  });
  expect(outcome).toBe("parked_unapplied");
  expect(await parked(gatewayPaymentId)).toMatchObject({
    amountMinor: 49_900,
    status: "OPEN",
  });
});

it("a product payment taken in another currency is parked in that currency, never as rupees", async () => {
  const { orderId, gatewayPaymentId } = order();
  expect(
    await routeCapturedPayment({
      orderId,
      gatewayPaymentId,
      notes: { type: "digital_product_purchase" },
      amountPaise: 4_900,
      currency: "usd",
    }),
  ).toBe("parked_not_inr");
  expect(
    await prisma.parkedCapture.findUniqueOrThrow({
      where: { gatewayPaymentId },
      select: { currency: true, reason: true },
    }),
  ).toEqual({ currency: "USD", reason: "NOT_INR" });
  expect(
    await prisma.ledgerTransaction.count({
      where: { idempotencyKey: `unapplied:${gatewayPaymentId}` },
    }),
  ).toBe(0);
});

it("a top-up's money that carries notes nobody can read is parked", async () => {
  const { orderId, gatewayPaymentId } = order();
  expect(
    await routeCapturedPayment({
      orderId,
      gatewayPaymentId,
      notes: { type: "credit_purchase" },
      amountPaise: 60_000,
      currency: "INR",
    }),
  ).toBe("parked_unapplied");
  expect(await parked(gatewayPaymentId)).toMatchObject({
    amountMinor: 60_000,
  });
});

it("an organisation's top-up that took another amount credits no wallet, and is stuck work for a person", async () => {
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource: "WALLET",
      walletBalancePaise: 0,
    },
  });
  await prisma.organization.create({
    data: {
      id: orgId,
      name: "Wipro",
      slug: `org-${orgId}`,
      status: "ACTIVE",
      billingAccountId: account.id,
    },
  });
  const { orderId, gatewayPaymentId } = order();
  const { id } = await prisma.walletTopUp.create({
    data: {
      billingAccountId: account.id,
      clientIdempotencyKey: randomUUID(),
      gatewayOrderId: orderId,
      amountPaise: BigInt(100_000),
      status: "PENDING",
    },
  });
  await routeCapturedPayment({
    orderId,
    gatewayPaymentId,
    notes: {},
    amountPaise: 60_000,
    currency: "INR",
  });
  expect(
    await prisma.walletTopUp.findFirst({
      where: {
        id,
        gatewayPaymentId,
        ...uncreditedTopUpWhere(new Date(Date.now() + 10 * 60_000)),
      },
      select: {
        billingAccount: { select: { walletBalancePaise: true } },
      },
    }),
  ).toMatchObject({ billingAccount: { walletBalancePaise: 0 } });
});
