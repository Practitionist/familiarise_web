/**
 * An organisation invoice stays payable online after a capture parked against it went back to the payer, on
 * Postgres through the real pay route, the signed webhook route and the back-office refund door, with only the
 * gateway faked. The next "Pay" makes a new order once every rupee of the old one is recorded as returned, and
 * not before; a capture that still arrives on the old order settles the invoice once or is parked.
 */
import { beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import {
  capturedOn,
  deliverSigned,
  gatewayKeysForSuite,
  gatewayRefund,
  refundEventOf,
  signWebhooksWithSuiteSecret,
  type CapturedPayment,
  type GatewayRefund,
} from "../booking/harness-webhook.vt";
import { heldFor } from "../booking/harness-parked.vt";

interface GatewayOrder {
  id: string;
  amount: number;
  notes: Record<string, string>;
  payments: CapturedPayment[];
}
/** The gateway's orders; an order that ever captured reads `paid`, also after its payment is refunded. */
const mockOrders = vi.hoisted(() => new Map<string, GatewayOrder>());
/** Runs once while the next order is being created. */
const mockDuringMint: { current: null | (() => Promise<void>) } = vi.hoisted(
  () => ({
    current: null,
  }),
);
const mockActor = vi.hoisted(() => ({ userId: "", membershipId: "" }));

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
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await (
    await vi.importActual<typeof import("../booking/harness-webhook.vt")>(
      "../booking/harness-webhook.vt",
    )
  ).razorpayClientMock()),
  createRazorpayOrder: async (p: {
    amount: number;
    metadata: Record<string, string>;
  }) => {
    const during = mockDuringMint.current;
    mockDuringMint.current = null;
    if (during) await during();
    const id = `order_${(await vi.importActual<typeof import("node:crypto")>("node:crypto")).randomUUID().replaceAll("-", "").slice(0, 14)}`;
    mockOrders.set(id, {
      id,
      amount: p.amount,
      notes: p.metadata,
      payments: [],
    });
    return { id };
  },
  fetchRazorpayOrder: async (id: string) => {
    const order = mockOrders.get(id);
    return order
      ? {
          id,
          amount: order.amount,
          currency: "INR",
          notes: order.notes,
          status: order.payments.length > 0 ? "paid" : "created",
        }
      : null;
  },
  readRazorpayOrderHolding: async (id: string) => {
    const held = mockOrders
      .get(id)
      ?.payments.find((p) => p.status === "captured");
    return held
      ? { kind: "captured", paymentId: held.id, amountPaise: held.amount }
      : { kind: "empty", onlyFailed: false };
  },
}));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireOrgAccess: async () => ({
    member: { id: mockActor.membershipId },
    org: { status: "ACTIVE" },
  }),
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: mockActor.userId, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));

import { POST as payInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pay/route";
import { POST as refundToSource } from "../../../app/api/admin/refunds/parked-capture/route";
import { recordBankTransferReceipt } from "../../../lib/payments/billing/org-invoice-settlement";
import { reconcileOrgInvoicePayments } from "../../../lib/payments/billing/reconcile-invoice-payments";

/** ₹1,180: ₹1,000 of services plus 18% IGST. */
const TOTAL = 118_000;
/** ₹180 that reaches the bank while the ₹1,180 checkout is open. */
const BANKED = 18_000;
const REST = TOTAL - BANKED;
const DAY = 86_400_000;

signWebhooksWithSuiteSecret();

const refundsAt = new Map<string, GatewayRefund[]>();
const paymentNamed = (id: string) => {
  const found = [...mockOrders.values()]
    .flatMap((o) => o.payments)
    .find((p) => p.id === id);
  if (!found) throw new Error(`no gateway payment ${id}`);
  return found;
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** Razorpay's refund REST for the back-office door: a new refund is answered pending. */
async function refundRest(url: string | URL | Request, init?: RequestInit) {
  const listed = /\/payments\/([^/?]+)\/refunds\?/.exec(String(url));
  if (listed) return json({ items: refundsAt.get(listed[1]) ?? [] });
  const created = /\/payments\/([^/?]+)\/refund$/.exec(String(url));
  if (!created || init?.method !== "POST") return new Response("{}");
  const body = JSON.parse(String(init.body)) as {
    amount: number;
    notes: Record<string, string>;
  };
  const refund = {
    ...gatewayRefund(paymentNamed(created[1]), body.amount, "pending"),
    notes: body.notes,
  };
  refundsAt.set(created[1], [...(refundsAt.get(created[1]) ?? []), refund]);
  return json(refund);
}
gatewayKeysForSuite(refundRest as typeof fetch);

beforeAll(async () => {
  mockActor.userId = (await seedUser("ADMIN")).userId;
});

interface Invoice {
  orgId: string;
  invoiceId: string;
}

/** An ISSUED ₹1,180 invoice of an active organisation, due in a week. */
async function issuedInvoice(): Promise<Invoice> {
  const orgId = randomUUID();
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
  const membership = await prisma.orgMembership.create({
    data: {
      organizationId: orgId,
      userId: mockActor.userId,
      role: "OWNER",
      status: "ACTIVE",
    },
    select: { id: true },
  });
  mockActor.membershipId = membership.id;
  const invoice = await prisma.organizationInvoice.create({
    data: {
      billingAccountId: account.id,
      organizationId: orgId,
      invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      status: "ISSUED",
      subtotalPaise: 100_000,
      igstPaise: 18_000,
      totalPaise: TOTAL,
      dueDate: new Date(Date.now() + 7 * DAY),
    },
    select: { id: true },
  });
  return { orgId, invoiceId: invoice.id };
}

async function pay(at: Invoice) {
  const res = await payInvoice(
    new NextRequest("https://x.test/api", { method: "POST" }),
    { params: Promise.resolve(at) },
  );
  return {
    status: res.status,
    body: (await res.json()) as {
      code?: string;
      razorpayOrderId: string;
      amountPaise: number;
    },
  };
}

const bank = (at: Invoice, amountPaise: number) =>
  prisma.$transaction((tx) =>
    recordBankTransferReceipt(tx, {
      organizationId: at.orgId,
      invoiceId: at.invoiceId,
      utr: `UTR${randomUUID().slice(0, 12)}`,
      amountPaise,
      receivedOn: new Date(),
      recordedById: mockActor.userId,
      actorOrgMembershipId: mockActor.membershipId,
    }),
  );

/** The payer completes checkout on `orderId`; the webhook is delivered unless the case loses it. */
async function capture(orderId: string, opts: { deliver?: boolean } = {}) {
  const order = mockOrders.get(orderId);
  if (!order) throw new Error(`no gateway order ${orderId}`);
  const { payment, event } = capturedOn(orderId);
  payment.amount = order.amount;
  payment.notes = order.notes;
  order.payments.push(payment);
  if (opts.deliver !== false) await deliverSigned(event);
  return { payment, event };
}

/** The gateway reports `refund` at `status`; a payment returned in full reads refunded, one not returned reads captured. */
async function report(
  payment: CapturedPayment,
  refund: GatewayRefund,
  status: GatewayRefund["status"],
) {
  Object.assign(refund, { status });
  const whole = refund.amount === payment.amount && status !== "failed";
  payment.status = whole ? "refunded" : "captured";
  await deliverSigned(refundEventOf(payment, refund));
}

const click = (gatewayPaymentId: string) =>
  refundToSource(
    new NextRequest("https://x.test/api/admin/refunds/parked-capture", {
      method: "POST",
      body: JSON.stringify({
        gatewayPaymentId,
        confirm: "REFUND",
        reason: "paid more than the invoice owes",
      }),
    }),
    { params: Promise.resolve({}) },
  );

/** ₹1,180 paid online after ₹180 of it had reached the bank: the invoice owes ₹1,000, so the capture is parked. */
async function parkedOverpayment() {
  const at = await issuedInvoice();
  const first = await pay(at);
  expect(first).toMatchObject({ status: 200, body: { amountPaise: TOTAL } });
  await bank(at, BANKED);
  const orderId = first.body.razorpayOrderId;
  const { payment, event } = await capture(orderId);
  expect(await heldFor(payment.id)).toBe(TOTAL);
  return { at, orderId, payment, event };
}

/** The invoice and everything that settled it. */
async function booksOf(at: Invoice) {
  const [invoice, receipts, paid] = await Promise.all([
    prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: at.invoiceId },
      select: { status: true, providerPaymentOrderId: true },
    }),
    prisma.organizationInvoiceReceipt.findMany({
      where: { invoiceId: at.invoiceId },
      select: { amountPaise: true },
    }),
    prisma.ledgerTransaction.count({
      where: { idempotencyKey: `invoicepaid:${at.invoiceId}` },
    }),
  ]);
  return {
    status: invoice.status,
    orderId: invoice.providerPaymentOrderId,
    receivedPaise: receipts.reduce((sum, r) => sum + Number(r.amountPaise), 0),
    gatewaySettlements: paid,
  };
}

/** Pays the ₹1,000 still owed on a new order and settles the invoice at exactly ₹1,180. */
async function expectPayableOnce(at: Invoice, oldOrderId: string) {
  const next = await pay(at);
  expect(next).toMatchObject({ status: 200, body: { amountPaise: REST } });
  expect(next.body.razorpayOrderId).not.toBe(oldOrderId);
  await capture(next.body.razorpayOrderId);
  expect(await booksOf(at)).toEqual({
    status: "PAID",
    orderId: null,
    receivedPaise: TOTAL,
    gatewaySettlements: 1,
  });
}

it("refund events: while the ₹1,180 is held or its refund is pending Pay refuses, a replay changes nothing, and once it is processed the next Pay makes a ₹1,000 order that settles the invoice", async () => {
  const { at, orderId, payment } = await parkedOverpayment();
  expect(await pay(at)).toMatchObject({
    status: 409,
    body: { code: "PAYMENT_CAPTURE_REQUIRES_REVIEW" },
  });
  const refund = gatewayRefund(payment, TOTAL, "pending");
  await report(payment, refund, "pending");
  expect(await pay(at)).toMatchObject({
    status: 409,
    body: { code: "PAYMENT_CAPTURE_UNCONFIRMED" },
  });

  await report(payment, refund, "processed");
  await report(payment, refund, "processed");

  expect(await heldFor(payment.id)).toBe(0);
  await expectPayableOnce(at, orderId);
});

it("the back-office door: two operators ask for one refund, and once it is processed the invoice is payable again", async () => {
  const { at, orderId, payment } = await parkedOverpayment();

  const clicks = await Promise.all([click(payment.id), click(payment.id)]);

  expect(clicks.map((r) => r.status).sort()).toEqual([200, 409]);
  const sent = refundsAt.get(payment.id) ?? [];
  expect(sent.map((r) => r.amount)).toEqual([TOTAL]);
  payment.status = "refunded";
  expect(await pay(at)).toMatchObject({ status: 409 });

  await report(payment, sent[0], "processed");

  expect(await heldFor(payment.id)).toBe(0);
  await expectPayableOnce(at, orderId);
});

it("a ₹400 refund leaves ₹780 held, so Pay still refuses and keeps the order", async () => {
  const { at, orderId, payment } = await parkedOverpayment();

  await report(payment, gatewayRefund(payment, 40_000, "pending"), "processed");

  expect(await heldFor(payment.id)).toBe(TOTAL - 40_000);
  expect(await pay(at)).toMatchObject({
    status: 409,
    body: { code: "PAYMENT_CAPTURE_REQUIRES_REVIEW" },
  });
  expect(await booksOf(at)).toMatchObject({ status: "ISSUED", orderId });
});

it("a refund the bank fails keeps the ₹1,180 held and Pay refused; the refund that follows frees the invoice", async () => {
  const { at, orderId, payment } = await parkedOverpayment();
  const failing = gatewayRefund(payment, TOTAL, "pending");
  await report(payment, failing, "pending");

  await report(payment, failing, "failed");

  expect(await heldFor(payment.id)).toBe(TOTAL);
  expect(await pay(at)).toMatchObject({
    status: 409,
    body: { code: "PAYMENT_CAPTURE_REQUIRES_REVIEW" },
  });

  await report(payment, gatewayRefund(payment, TOTAL, "pending"), "processed");
  await expectPayableOnce(at, orderId);
});

it("a refunded capture delivered again, and a new ₹1,180 capture on the replaced order, are never applied to the invoice", async () => {
  const { at, orderId, payment, event } = await parkedOverpayment();
  await report(payment, gatewayRefund(payment, TOTAL, "pending"), "processed");
  const next = await pay(at);

  await deliverSigned(event);
  const late = await capture(orderId);

  expect(await booksOf(at)).toEqual({
    status: "ISSUED",
    orderId: next.body.razorpayOrderId,
    receivedPaise: BANKED,
    gatewaySettlements: 0,
  });
  expect(await heldFor(payment.id)).toBe(0);
  expect(await heldFor(late.payment.id)).toBe(TOTAL);
});

it("a late capture on the replaced order that equals the debt settles the invoice once, and the new order's capture is parked", async () => {
  const { at, orderId, payment } = await parkedOverpayment();
  await report(payment, gatewayRefund(payment, TOTAL, "pending"), "processed");
  const next = await pay(at);
  const replaced = mockOrders.get(orderId);
  if (!replaced) throw new Error("the replaced order is gone");
  replaced.amount = REST;

  const [late, onNew] = await Promise.all([
    capture(orderId),
    capture(next.body.razorpayOrderId),
  ]);

  expect(await booksOf(at)).toEqual({
    status: "PAID",
    orderId: null,
    receivedPaise: TOTAL,
    gatewaySettlements: 1,
  });
  const held = await Promise.all([
    heldFor(late.payment.id),
    heldFor(onNew.payment.id),
  ]);
  expect(held.sort((a, b) => a - b)).toEqual([0, REST]);
});

it("two people pressing Pay after the refund get the same order", async () => {
  const { at, orderId, payment } = await parkedOverpayment();
  await report(payment, gatewayRefund(payment, TOTAL, "pending"), "processed");
  let second: Awaited<ReturnType<typeof pay>> | undefined;
  mockDuringMint.current = async () => {
    second = await pay(at);
  };

  const first = await pay(at);

  expect(first.status).toBe(200);
  expect(second?.status).toBe(200);
  expect(first.body.razorpayOrderId).toBe(second?.body.razorpayOrderId);
  expect(first.body.razorpayOrderId).not.toBe(orderId);
});

it("an order the gateway calls paid with no recorded refund stays refused", async () => {
  const at = await issuedInvoice();
  const first = await pay(at);
  const { payment } = await capture(first.body.razorpayOrderId, {
    deliver: false,
  });
  payment.status = "refunded";

  expect(await pay(at)).toMatchObject({
    status: 409,
    body: { code: "PAYMENT_CAPTURE_UNCONFIRMED" },
  });
});

it("once the bank settled the invoice, the healer retires the refunded order instead of failing on it at every run", async () => {
  const { at, payment } = await parkedOverpayment();
  await bank(at, REST);
  await report(payment, gatewayRefund(payment, TOTAL, "pending"), "processed");
  // The healer walks every invoice in id order, five a run; only this one is of interest.
  await prisma.organizationInvoice.updateMany({
    where: { id: { not: at.invoiceId } },
    data: { providerPaymentOrderId: null },
  });

  const run = await reconcileOrgInvoicePayments();

  expect(run).toMatchObject({ success: true, scanned: 1, failed: 0 });
  expect(await booksOf(at)).toEqual({
    status: "PAID",
    orderId: null,
    receivedPaise: TOTAL,
    gatewaySettlements: 0,
  });
});
