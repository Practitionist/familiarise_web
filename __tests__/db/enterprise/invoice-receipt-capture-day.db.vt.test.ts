/**
 * An organisation invoice's gateway receipt is dated with the India day the gateway took the money, on Postgres
 * through the signed webhook route, the reconciler and the pay page, with only the Razorpay SDK faked. Every case
 * runs months after its capture, so a receipt dated by the processing clock cannot pass.
 */
import { beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { newId } from "../../../lib/ids/new-id";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import {
  deliverSigned,
  gatewayKeysForSuite,
  signWebhooksWithSuiteSecret,
  type CapturedPayment,
} from "../booking/harness-webhook.vt";

const mockPayments = await vi.hoisted(async () => {
  const { CapturedPayment } = await import("../booking/harness-webhook.vt");
  return new Map<string, CapturedPayment>();
});
const mockActor = vi.hoisted(() => ({ userId: "", membershipId: "" }));

vi.mock("razorpay", () =>
  vi.fn().mockImplementation(function () {
    return {
      orders: {
        fetch: async (orderId: string) => ({
          id: orderId,
          status: "paid",
          amount: mockPayments.get(orderId)?.amount,
          currency: "INR",
          notes: mockPayments.get(orderId)?.notes,
        }),
        fetchPayments: async (orderId: string) => ({
          items: [mockPayments.get(orderId)],
        }),
      },
    };
  }),
);
vi.mock("next/server", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-webhook.vt")>(
      "../booking/harness-webhook.vt",
    )
  ).afterCollectorMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireOrgAccess: async () => ({
    member: { id: mockActor.membershipId },
    org: { status: "ACTIVE" },
  }),
}));

import { POST as payInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pay/route";
import { reconcileOrgInvoicePayments } from "../../../lib/payments/billing/reconcile-invoice-payments";

/** ₹1,180: ₹1,000 of services plus 18% IGST. */
const TOTAL = 118_000;
/** 23:50 IST on 31 March 2026, the last evening of the financial year. */
const MARCH_31_2350_IST = new Date("2026-03-31T18:20:00Z");
/** 00:03 IST on 1 April 2026. */
const APRIL_1_0003_IST = new Date("2026-03-31T18:33:00Z");

signWebhooksWithSuiteSecret();
gatewayKeysForSuite();
beforeAll(async () => {
  mockActor.userId = (await seedUser("ADMIN")).userId;
});

/** An ISSUED ₹1,180 invoice whose open order the payer paid at `startedAt`. */
async function paidOrder(startedAt: Date) {
  const orgId = newId();
  const orderId = `order_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource: "INVOICE",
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
  mockActor.membershipId = (
    await prisma.orgMembership.create({
      data: {
        organizationId: orgId,
        userId: mockActor.userId,
        role: "OWNER",
        status: "ACTIVE",
      },
      select: { id: true },
    })
  ).id;
  const { id: invoiceId } = await prisma.organizationInvoice.create({
    data: {
      billingAccountId: account.id,
      organizationId: orgId,
      invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      status: "ISSUED",
      subtotalPaise: 100_000,
      igstPaise: 18_000,
      totalPaise: TOTAL,
      dueDate: new Date("2026-04-15T00:00:00Z"),
      providerPaymentOrderId: orderId,
    },
    select: { id: true },
  });
  const payment: CapturedPayment = {
    id: `pay_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
    entity: "payment",
    amount: TOTAL,
    currency: "INR",
    status: "captured",
    order_id: orderId,
    method: "card",
    notes: { type: "invoice_payment", invoiceId, organizationId: orgId },
    created_at: startedAt.getTime() / 1000,
  };
  mockPayments.set(orderId, payment);
  return { orgId, invoiceId, payment };
}

const capturedEvent = (payment: CapturedPayment, capturedAt: Date) => ({
  entity: "event",
  account_id: "acc_dbtier",
  event: "payment.captured",
  contains: ["payment"],
  created_at: capturedAt.getTime() / 1000,
  payload: { payment: { entity: payment } },
});

/** The invoice's status and the day of its one receipt. */
async function receiptOf(invoiceId: string) {
  const [invoice, receipt] = await Promise.all([
    prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { status: true },
    }),
    prisma.organizationInvoiceReceipt.findFirst({
      where: { invoiceId },
      select: { receivedOn: true },
    }),
  ]);
  return {
    status: invoice.status,
    receivedOn: receipt?.receivedOn.toISOString().slice(0, 10) ?? null,
  };
}

/** The reconciler rotates bounded pages; this runs it until the invoice was read. */
async function reconcileUntilRead(invoiceId: string) {
  for (let run = 0; run < 20; run += 1) {
    await reconcileOrgInvoicePayments({ startedAt: Date.now() });
    if ((await receiptOf(invoiceId)).receivedOn) return;
  }
}

const RECEIVED_MARCH_31 = { status: "PAID", receivedOn: "2026-03-31" };

it("the webhook dates it by the signed event, not by when it was processed or the payment was started", async () => {
  const { invoiceId, payment } = await paidOrder(MARCH_31_2350_IST);

  await deliverSigned(capturedEvent(payment, APRIL_1_0003_IST));

  expect(await receiptOf(invoiceId)).toEqual({
    status: "PAID",
    receivedOn: "2026-04-01",
  });
});

it("the webhook keeps a capture of 23:50 IST on 31 March in March", async () => {
  const { invoiceId, payment } = await paidOrder(MARCH_31_2350_IST);

  await deliverSigned(capturedEvent(payment, MARCH_31_2350_IST));

  expect(await receiptOf(invoiceId)).toEqual(RECEIVED_MARCH_31);
});

it("the reconciler dates a capture whose webhook never arrived by the payment's own time", async () => {
  const { invoiceId } = await paidOrder(MARCH_31_2350_IST);

  await reconcileUntilRead(invoiceId);

  expect(await receiptOf(invoiceId)).toEqual(RECEIVED_MARCH_31);
}, 60_000);

it("the reconciler prefers a stored signed event over the payment's start", async () => {
  const { invoiceId, payment } = await paidOrder(MARCH_31_2350_IST);
  await deliverSigned(capturedEvent(payment, APRIL_1_0003_IST), { run: false });

  await reconcileUntilRead(invoiceId);

  expect(await receiptOf(invoiceId)).toEqual({
    status: "PAID",
    receivedOn: "2026-04-01",
  });
}, 60_000);

it("the pay page's recovery dates it by the payment's own time", async () => {
  const at = await paidOrder(MARCH_31_2350_IST);

  const res = await payInvoice(
    new NextRequest("https://x.test/api", { method: "POST" }),
    { params: Promise.resolve({ orgId: at.orgId, invoiceId: at.invoiceId }) },
  );

  expect((await res.json()).code).toBe("INVOICE_ALREADY_PAID");
  expect(await receiptOf(at.invoiceId)).toEqual(RECEIVED_MARCH_31);
});
