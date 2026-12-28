/**
 * A capture not in INR whose webhook never arrived, on real Postgres with only the
 * gateway faked: every recovery parks it as the webhook does, where an operator can
 * refund it. Nothing is booked for it, and a second run adds nothing.
 */
import { createHmac, randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type GatewayPayment = {
  id: string;
  order_id: string;
  status: string;
  amount: number;
  currency: string;
  notes: Record<string, string>;
};
/** What the gateway holds on each order, and the notes the app wrote on it. */
const orders = vi.hoisted(
  () =>
    new Map<
      string,
      { notes: Record<string, string>; payments: GatewayPayment[] }
    >(),
);
vi.hoisted(() => {
  process.env.RAZORPAY_KEY_ID = "rzp_test_dbtier";
  process.env.RAZORPAY_SECRET = "dbtier_secret";
});
vi.mock("razorpay", () => ({
  default: class {
    orders = {
      fetchPayments: async (id: string) => {
        const items = orders.get(id)?.payments ?? [];
        return { count: items.length, items };
      },
      fetch: async (id: string) => ({
        id,
        status: "paid",
        amount: 59_000,
        currency: "INR",
        notes: orders.get(id)?.notes ?? {},
      }),
    };
    payments = {
      fetch: async (id: string) =>
        [...orders.values()]
          .flatMap((order) => order.payments)
          .find((payment) => payment.id === id),
    };
  },
}));
const checkpoint = vi.hoisted(() => ({ after: null as string | null }));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  readJobCheckpoint: async () => checkpoint.after,
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
      "../../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: async () => ({
    session: { user: { id: "u-1" } },
    member: { id: null },
    org: { status: "ACTIVE" },
  }),
}));

import { POST as payInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pay/route";
import { POST as verifyTopUp } from "../../../app/api/organizations/[orgId]/billing-account/wallet/top-ups/[topUpId]/verify/route";
import { newId } from "../../../lib/ids/new-id";
import { reconcileOrgInvoicePayments } from "../../../lib/payments/billing/reconcile-invoice-payments";
import prisma from "../../../lib/prisma";
import { cleanupAbandonedOrgTopUps } from "../../../scripts/cleanup/cleanup-abandoned-org-top-ups";
import { recoverStandaloneOrder } from "../../../scripts/payments/reconcile-standalone-purchases";
import { seedHost } from "../booking/harness";
import { seedUser } from "../seed";

const gatewayId = (prefix: string) =>
  `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 14)}`;

/** A $9.00 capture on `orderId`, beside any other payment of that order. */
function foreignCaptureOn(orderId: string, notes: Record<string, string>) {
  const payment = {
    id: gatewayId("pay"),
    order_id: orderId,
    status: "captured",
    amount: 900,
    currency: "USD",
    notes,
  };
  orders.set(orderId, { notes, payments: [payment] });
  return payment.id;
}

async function expectParkedOnce(paymentId: string, orderId: string) {
  expect(
    await prisma.parkedCapture.findMany({
      where: { gatewayOrderId: orderId },
      select: {
        gatewayPaymentId: true,
        currency: true,
        amountMinor: true,
        reason: true,
        status: true,
      },
    }),
  ).toMatchObject([
    {
      gatewayPaymentId: paymentId,
      currency: "USD",
      amountMinor: 900,
      reason: "NOT_INR",
      status: "OPEN",
    },
  ]);
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `unapplied-capture:${paymentId}` },
    }),
  ).toBe(1);
  // Its value in INR is not known, so no ledger line names it.
  expect(
    await prisma.ledgerTransaction.count({
      where: { idempotencyKey: { contains: paymentId } },
    }),
  ).toBe(0);
}

async function seedOrg() {
  const org = await prisma.organization.create({
    data: { name: "Acme", slug: `foreign-${randomUUID()}`, status: "ACTIVE" },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: `${randomUUID()}@db-tier.example.invalid`,
      fundingSource: "WALLET",
      walletBalancePaise: 0,
    },
  });
  return { orgId: org.id, billingAccountId: account.id };
}

async function seedTopUp() {
  const { orgId, billingAccountId } = await seedOrg();
  const orderId = gatewayId("order");
  const topUp = await prisma.walletTopUp.create({
    data: {
      billingAccountId,
      clientIdempotencyKey: randomUUID(),
      gatewayOrderId: orderId,
      amountPaise: 59_000,
      createdAt: new Date(Date.now() - 72 * 3_600_000),
    },
    select: { id: true, clientIdempotencyKey: true },
  });
  const uncredited = async () => {
    expect(
      await prisma.walletTopUp.findUnique({
        where: { id: topUp.id },
        select: { status: true, billingAccount: true },
      }),
    ).toMatchObject({
      status: "PENDING",
      billingAccount: { walletBalancePaise: 0 },
    });
  };
  return { orgId, orderId, key: topUp.clientIdempotencyKey, uncredited };
}

async function seedInvoice() {
  const { orgId, billingAccountId } = await seedOrg();
  const orderId = gatewayId("order");
  // The recovery reads the invoices after its checkpoint, so it reads this one.
  checkpoint.after = newId();
  const { id: invoiceId } = await prisma.organizationInvoice.create({
    data: {
      id: newId(),
      billingAccountId,
      organizationId: orgId,
      invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      status: "ISSUED",
      subtotalPaise: 118_000,
      totalPaise: 118_000,
      dueDate: new Date(Date.now() + 7 * 86_400_000),
      providerPaymentOrderId: orderId,
    },
    select: { id: true },
  });
  const paymentId = foreignCaptureOn(orderId, {
    type: "invoice_payment",
    invoiceId,
    organizationId: orgId,
  });
  return { orgId, invoiceId, orderId, paymentId };
}

beforeEach(() => orders.clear());

it("the abandoned top-up sweep parks it and leaves the top-up uncredited", async () => {
  const { orderId, uncredited } = await seedTopUp();
  const paymentId = foreignCaptureOn(orderId, {});

  for (let run = 0; run < 2; run++) {
    const { errors } = await cleanupAbandonedOrgTopUps({ limit: 1_000 });
    expect(errors.filter((e) => e.includes(orderId))).toEqual([]);
    await expectParkedOnce(paymentId, orderId);
    await uncredited();
  }
});

it("the top-up's return from checkout parks it and still answers pending", async () => {
  const { orgId, orderId, key, uncredited } = await seedTopUp();
  const paymentId = foreignCaptureOn(orderId, {});

  const res = await verifyTopUp(
    new NextRequest("http://x/verify", {
      method: "POST",
      body: JSON.stringify({
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: createHmac("sha256", "dbtier_secret")
          .update(`${orderId}|${paymentId}`)
          .digest("hex"),
      }),
    }),
    { params: Promise.resolve({ orgId, topUpId: key }) },
  );

  expect(await res.json()).toEqual({ status: "pending" });
  await expectParkedOnce(paymentId, orderId);
  await uncredited();
});

it("the invoice recovery parks it for review and leaves the invoice unpaid", async () => {
  const { invoiceId, orderId, paymentId } = await seedInvoice();

  for (let run = 0; run < 2; run++) {
    expect(await reconcileOrgInvoicePayments({ limit: 1 })).toMatchObject({
      success: true,
      scanned: 1,
      unapplied: 1,
      failed: 0,
    });
    await expectParkedOnce(paymentId, orderId);
  }
  expect(
    await prisma.organizationInvoice.findUnique({
      where: { id: invoiceId },
      select: { status: true, providerPaymentOrderId: true },
    }),
  ).toMatchObject({ status: "ISSUED", providerPaymentOrderId: orderId });
});

it("the invoice's Pay parks it and asks for no second payment", async () => {
  const { orgId, invoiceId, orderId, paymentId } = await seedInvoice();
  const res = await payInvoice(
    new NextRequest("http://x/pay", { method: "POST" }),
    { params: Promise.resolve({ orgId, invoiceId }) },
  );
  expect([res.status, (await res.json()).code]).toEqual([
    409,
    "PAYMENT_CAPTURE_REQUIRES_REVIEW",
  ]);
  await expectParkedOnce(paymentId, orderId);
});

it("the standalone sale recovery parks it and leaves the purchase unsettled", async () => {
  const host = await seedHost();
  const buyer = await seedUser();
  const product = await prisma.digitalProduct.create({
    data: {
      expertProfileId: host.expertProfileId,
      title: "Guide",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: 50_000,
    },
    select: { id: true },
  });
  const orderId = gatewayId("order");
  const purchase = await prisma.digitalProductPurchase.create({
    data: {
      productId: product.id,
      buyerId: buyer.userId,
      gatewayOrderId: orderId,
      amountPaise: 59_000,
    },
    select: { id: true },
  });
  const paymentId = foreignCaptureOn(orderId, {
    type: "digital_product_purchase",
  });

  expect(await recoverStandaloneOrder(orderId)).toBe("captured");
  expect(await recoverStandaloneOrder(orderId)).toBe("captured");

  await expectParkedOnce(paymentId, orderId);
  expect(
    await prisma.digitalProductPurchase.findUnique({
      where: { id: purchase.id },
      select: { status: true, paymentId: true },
    }),
  ).toMatchObject({ status: "PENDING", paymentId: null });
});

it("an INR capture on the same order still counts, and the foreign one is parked beside it", async () => {
  const { orderId, key } = await seedTopUp();
  const paymentId = foreignCaptureOn(orderId, {});
  const inr = gatewayId("pay");
  orders.get(orderId)?.payments.push({
    id: inr,
    order_id: orderId,
    status: "captured",
    amount: 59_000,
    currency: "INR",
    notes: {},
  });

  await cleanupAbandonedOrgTopUps({ limit: 1_000 });

  await expectParkedOnce(paymentId, orderId);
  expect(
    await prisma.walletTopUp.findFirst({
      where: { clientIdempotencyKey: key },
      select: { status: true, gatewayPaymentId: true },
    }),
  ).toMatchObject({ status: "CONFIRMED", gatewayPaymentId: inr });
});
