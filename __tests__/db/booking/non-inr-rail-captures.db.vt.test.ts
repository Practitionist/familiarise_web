/**
 * A capture in any currency but INR on a rail that is not a booking (here a
 * wallet top-up) is parked off the INR ledger like a booking's: the top-up
 * stays pending, the wallet and ledger are untouched, and no INR gateway fee
 * is posted.
 */
import { expect, it } from "vitest";
import "./harness-discovery.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { routeCapturedPayment } from "../../../app/api/webhooks/razorpay-dispatch";
import { gatewayFeeKey } from "../../../lib/payments/ledger/gateway-fee";

/** A wallet-funded organisation with a ₹1,000 top-up whose gateway order is minted and unpaid. */
async function pendingTopUp() {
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
      name: `Org ${orgId.slice(0, 6)}`,
      slug: `org-${orgId}`,
      status: "ACTIVE",
      billingAccountId: account.id,
    },
  });
  const orderId = `order_dbtier${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const topUp = await prisma.walletTopUp.create({
    data: {
      billingAccountId: account.id,
      clientIdempotencyKey: randomUUID(),
      gatewayOrderId: orderId,
      amountPaise: BigInt(100_000),
      status: "PENDING",
    },
  });
  return { billingAccountId: account.id, orderId, topUpId: topUp.id };
}

it("parks a USD capture of a top-up order off the INR ledger and books no fee", async () => {
  const { billingAccountId, orderId, topUpId } = await pendingTopUp();
  const gatewayPaymentId = `pay_dbtier${randomUUID().replace(/-/g, "").slice(0, 12)}`;

  const outcome = await routeCapturedPayment({
    orderId,
    notes: {},
    amountPaise: 100_000,
    currency: "USD",
    gatewayPaymentId,
    method: "card",
    fee: { feePaise: 2_360, taxPaise: 360 },
  });

  expect(outcome).toBe("parked_not_inr");
  expect(
    await prisma.walletTopUp.findUniqueOrThrow({
      where: { id: topUpId },
      select: { status: true },
    }),
  ).toMatchObject({ status: "PENDING" });
  expect(
    await prisma.billingAccount.findUniqueOrThrow({
      where: { id: billingAccountId },
      select: { walletBalancePaise: true },
    }),
  ).toMatchObject({ walletBalancePaise: 0 });
  expect(
    await prisma.ledgerTransaction.findUnique({
      where: { idempotencyKey: gatewayFeeKey(gatewayPaymentId) },
      select: { id: true },
    }),
  ).toBeNull();
  expect(
    await prisma.parkedCapture.findUniqueOrThrow({
      where: { gatewayPaymentId },
      select: { reason: true, currency: true, amountMinor: true },
    }),
  ).toMatchObject({
    reason: "NOT_INR",
    currency: "USD",
    amountMinor: 100_000,
  });
});
