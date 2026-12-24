/**
 * An organisation-invoice capture that settles no invoice, on Postgres: it is parked in UNAPPLIED_RECEIPTS with a
 * ParkedCapture row and one finding, so its gateway refund reverses that entry and closes the row instead of waiting.
 * The refund never touches the invoice, and a redelivery, a failed refund or an over-refund books nothing more.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import { gatewayId } from "../booking/harness-webhook.vt";
import {
  expectFindingKept,
  findingsOf,
  heldFor,
  listedFor,
  reversalsOf,
} from "../booking/harness-parked.vt";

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
vi.mock("../../../lib/payments/core/razorpay", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-webhook.vt")>(
      "../booking/harness-webhook.vt",
    )
  ).razorpayClientMock(),
);

import { applyOrgInvoiceCapture } from "../../../lib/payments/billing/org-invoice-settlement";
import { ParkedCaptureOverRefundError } from "../../../lib/payments/operations/parked-capture-refund";
import { UNAPPLIED_CAPTURE_STATE } from "../../../lib/payments/webhooks/unapplied-capture";
import {
  DeferSignal,
  handleOrgPaymentSuccess,
  handleRefundCreated,
} from "../../../app/api/webhooks/utils";

/** ₹1,180: ₹1,000 of services plus 18% IGST. */
const INVOICE_TOTAL = 118_000;
/** ₹1,000: a capture short of what the invoice owes. */
const SHORT_CAPTURE = 100_000;
const DAY = 86_400_000;

/** An active organisation billed by invoice. */
async function seedOrg() {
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
  return { orgId, billingAccountId: account.id };
}

/** An ISSUED ₹1,180 invoice due in a week, nothing received against it. */
async function issuedInvoice() {
  const { orgId, billingAccountId } = await seedOrg();
  const invoice = await prisma.organizationInvoice.create({
    data: {
      billingAccountId,
      organizationId: orgId,
      invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      status: "ISSUED",
      subtotalPaise: 100_000,
      igstPaise: 18_000,
      totalPaise: INVOICE_TOTAL,
      dueDate: new Date(Date.now() + 7 * DAY),
    },
    select: { id: true },
  });
  return { orgId, invoiceId: invoice.id };
}

interface Captured {
  orgId: string;
  invoiceId: string;
  orderId: string;
  gatewayPaymentId: string;
}

/** One delivery of a gateway capture on `orderId` naming the invoice, as the webhook applies it. */
const capture = (c: Captured, capturedPaise: number) =>
  prisma.$transaction((tx) =>
    applyOrgInvoiceCapture(tx, {
      invoiceId: c.invoiceId,
      gatewayPaymentId: c.gatewayPaymentId,
      gatewayOrderId: c.orderId,
      capturedPaise,
      captureTime: { kind: "signed_event", at: new Date() },
      notesOrganizationId: c.orgId,
    }),
  );

/** A fresh capture of the invoice on its own gateway order and payment. */
const onInvoice = (at: { orgId: string; invoiceId: string }): Captured => ({
  ...at,
  orderId: gatewayId("order"),
  gatewayPaymentId: gatewayId("pay"),
});

/** A ₹1,000 capture of a ₹1,180 invoice, parked. */
async function parkedShortCapture(): Promise<Captured> {
  const c = onInvoice(await issuedInvoice());
  expect(await capture(c, SHORT_CAPTURE)).toEqual({
    kind: "UNAPPLIED",
    reason: "AMOUNT_MISMATCH",
  });
  return c;
}

/** One `refund.*` event for the capture, as the dispatcher hands it to the handler. */
const refundEvent = (
  c: Captured,
  gatewayRefundId: string,
  amountPaise: number,
  status: "processed" | "failed",
) =>
  handleRefundCreated(
    gatewayRefundId,
    c.orderId,
    amountPaise,
    "INR",
    status,
    c.gatewayPaymentId,
    {},
    true,
  );

/** A money row is a result-extension proxy carrying an inspect symbol, so the readers below return its plain fields. */
const parkedRowOf = async (gatewayPaymentId: string) =>
  toPlain(
    await prisma.parkedCapture.findUnique({
      where: { gatewayPaymentId },
      select: {
        reason: true,
        currency: true,
        amountMinor: true,
        refundedMinor: true,
        status: true,
        paymentId: true,
        gatewayOrderId: true,
      },
    }),
  );

const journalKeyed = (idempotencyKey: string) =>
  prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: { invoiceId: true },
  });

/** Net GATEWAY_CLEARING movement of the capture's parked journal and its reversals, debits positive. */
async function clearingNetOf(gatewayPaymentId: string, refundIds: string[]) {
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      account: { kind: "GATEWAY_CLEARING" },
      transaction: {
        idempotencyKey: {
          in: [
            `unapplied:${gatewayPaymentId}`,
            ...refundIds.map((id) => `unapplied-refund:${id}`),
          ],
        },
      },
    },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (sum, e) =>
      sum +
      (e.direction === "DEBIT"
        ? Number(e.amountPaise)
        : -Number(e.amountPaise)),
    0,
  );
}

/** What the invoice, its receipts, its paid journal and its credit notes read; a refund of a parked capture changes none. */
async function invoiceBooks(invoiceId: string) {
  const [invoice, receipts, paidEntries, creditNotes] = await Promise.all([
    prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { status: true, providerPaymentId: true, paidAt: true },
    }),
    prisma.organizationInvoiceReceipt.findMany({
      where: { invoiceId },
      select: { reference: true, amountPaise: true },
    }),
    prisma.ledgerEntry.findMany({
      where: { transaction: { idempotencyKey: `invoicepaid:${invoiceId}` } },
      orderBy: { id: "asc" },
      select: { id: true, direction: true, amountPaise: true },
    }),
    prisma.creditNote.count({ where: { invoiceId } }),
  ]);
  return toPlain({ invoice, receipts, paidEntries, creditNotes });
}

it("a ₹1,000 capture of a ₹1,180 invoice is parked with its row, its journal and one finding, and listed on the Backlog; a redelivery adds nothing", async () => {
  const c = onInvoice(await issuedInvoice());

  expect(await capture(c, SHORT_CAPTURE)).toEqual({
    kind: "UNAPPLIED",
    reason: "AMOUNT_MISMATCH",
  });

  expect(
    toPlain(
      await prisma.parkedCapture.findMany({
        where: { gatewayPaymentId: c.gatewayPaymentId },
        select: {
          reason: true,
          currency: true,
          amountMinor: true,
          refundedMinor: true,
          status: true,
          paymentId: true,
          gatewayOrderId: true,
        },
      }),
    ),
  ).toEqual([
    {
      reason: "INVOICE_UNSETTLED",
      currency: "INR",
      amountMinor: SHORT_CAPTURE,
      refundedMinor: 0,
      status: "OPEN",
      paymentId: null,
      gatewayOrderId: c.orderId,
    },
  ]);
  expect(await journalKeyed(`unapplied:${c.gatewayPaymentId}`)).toEqual({
    invoiceId: c.invoiceId,
  });
  expect(await heldFor(c.gatewayPaymentId)).toBe(SHORT_CAPTURE);
  const findings = await findingsOf(c.gatewayPaymentId);
  expect(findings).toHaveLength(1);
  expect(findings[0].context).toMatchObject({
    reason: "INVOICE_UNSETTLED",
    invoiceReason: "AMOUNT_MISMATCH",
    invoiceId: c.invoiceId,
    gatewayPaymentId: c.gatewayPaymentId,
    orderId: c.orderId,
    paymentId: null,
    amount: SHORT_CAPTURE,
    currency: "INR",
    outstandingPaise: INVOICE_TOTAL,
  });
  expect(await invoiceBooks(c.invoiceId)).toMatchObject({
    invoice: { status: "ISSUED", providerPaymentId: null, paidAt: null },
    receipts: [],
  });
  expect(await listedFor(c.gatewayPaymentId)).toEqual([
    expect.objectContaining({
      state: UNAPPLIED_CAPTURE_STATE.INVOICE_UNSETTLED,
    }),
  ]);

  expect(await capture(c, SHORT_CAPTURE)).toEqual({
    kind: "UNAPPLIED",
    reason: "ALREADY_UNAPPLIED",
  });
  expect(
    await prisma.parkedCapture.count({
      where: { gatewayPaymentId: c.gatewayPaymentId },
    }),
  ).toBe(1);
  expect(await heldFor(c.gatewayPaymentId)).toBe(SHORT_CAPTURE);
  expect(await findingsOf(c.gatewayPaymentId)).toHaveLength(1);
});

it("a full ₹1,000 refund of the parked capture is handled, not deferred: it reverses the parked entry once and closes the row, and the invoice stays as it was", async () => {
  const c = await parkedShortCapture();
  const before = await invoiceBooks(c.invoiceId);
  const refundId = gatewayId("rfnd");

  const result = await refundEvent(c, refundId, SHORT_CAPTURE, "processed");

  expect(result).not.toBeInstanceOf(DeferSignal);
  expect(await journalKeyed(`unapplied-refund:${refundId}`)).not.toBeNull();
  expect(await parkedRowOf(c.gatewayPaymentId)).toMatchObject({
    status: "REFUNDED",
    refundedMinor: SHORT_CAPTURE,
  });
  expect(await heldFor(c.gatewayPaymentId)).toBe(0);
  expect(await reversalsOf(c.gatewayPaymentId)).toBe(1);
  expect(await clearingNetOf(c.gatewayPaymentId, [refundId])).toBe(0);
  expect(await listedFor(c.gatewayPaymentId)).toEqual([]);
  await expectFindingKept(c.gatewayPaymentId, "INVOICE_UNSETTLED");
  // The refund is the parked capture's own: no invoice refund, credit note or booking refund row.
  expect(await invoiceBooks(c.invoiceId)).toEqual(before);
  expect(before).toMatchObject({
    invoice: { status: "ISSUED" },
    receipts: [],
    creditNotes: 0,
  });
  expect(await journalKeyed(`invoice-refund:${refundId}`)).toBeNull();
  expect(await prisma.refund.count({ where: { refundId } })).toBe(0);

  const replay = await refundEvent(c, refundId, SHORT_CAPTURE, "processed");

  expect(replay).not.toBeInstanceOf(DeferSignal);
  expect(
    await prisma.parkedCaptureRefund.count({
      where: { gatewayRefundId: refundId },
    }),
  ).toBe(1);
  expect(await reversalsOf(c.gatewayPaymentId)).toBe(1);
  expect(await heldFor(c.gatewayPaymentId)).toBe(0);
});

it("a ₹400 refund keeps the row open, a ₹700 one beyond the ₹600 still held is refused and books nothing, and the ₹600 that follows closes it", async () => {
  const c = await parkedShortCapture();
  const first = gatewayId("rfnd");
  const over = gatewayId("rfnd");
  const rest = gatewayId("rfnd");

  await refundEvent(c, first, 40_000, "processed");
  expect(await parkedRowOf(c.gatewayPaymentId)).toMatchObject({
    status: "OPEN",
    refundedMinor: 40_000,
  });
  expect(await heldFor(c.gatewayPaymentId)).toBe(60_000);
  expect(await listedFor(c.gatewayPaymentId)).toHaveLength(1);

  await expect(refundEvent(c, over, 70_000, "processed")).rejects.toThrow(
    ParkedCaptureOverRefundError,
  );
  expect(
    await prisma.parkedCaptureRefund.count({
      where: { gatewayRefundId: over },
    }),
  ).toBe(0);
  expect(await journalKeyed(`unapplied-refund:${over}`)).toBeNull();
  expect(await parkedRowOf(c.gatewayPaymentId)).toMatchObject({
    status: "OPEN",
    refundedMinor: 40_000,
  });

  await refundEvent(c, rest, 60_000, "processed");
  expect(await parkedRowOf(c.gatewayPaymentId)).toMatchObject({
    status: "REFUNDED",
    refundedMinor: SHORT_CAPTURE,
  });
  expect(await heldFor(c.gatewayPaymentId)).toBe(0);
  expect(await reversalsOf(c.gatewayPaymentId)).toBe(2);
  expect(await clearingNetOf(c.gatewayPaymentId, [first, rest])).toBe(0);
  expect(await listedFor(c.gatewayPaymentId)).toEqual([]);
});

it("a refund that arrives before its capture is parked waits and books nothing; once the capture is parked the same refund applies", async () => {
  const c = onInvoice(await issuedInvoice());
  const refundId = gatewayId("rfnd");

  const early = await refundEvent(c, refundId, SHORT_CAPTURE, "processed");

  expect(early).toBeInstanceOf(DeferSignal);
  expect(
    await prisma.parkedCaptureRefund.count({
      where: { gatewayRefundId: refundId },
    }),
  ).toBe(0);
  expect(await journalKeyed(`unapplied-refund:${refundId}`)).toBeNull();
  expect(await journalKeyed(`invoice-refund:${refundId}`)).toBeNull();

  expect(await capture(c, SHORT_CAPTURE)).toEqual({
    kind: "UNAPPLIED",
    reason: "AMOUNT_MISMATCH",
  });
  const redriven = await refundEvent(c, refundId, SHORT_CAPTURE, "processed");

  expect(redriven).not.toBeInstanceOf(DeferSignal);
  expect(await parkedRowOf(c.gatewayPaymentId)).toMatchObject({
    status: "REFUNDED",
    refundedMinor: SHORT_CAPTURE,
  });
  expect(await heldFor(c.gatewayPaymentId)).toBe(0);
  expect(await reversalsOf(c.gatewayPaymentId)).toBe(1);
});

it("a second ₹1,180 capture of an invoice another capture already paid is parked, and its refund closes its row and leaves the paid invoice, its receipt and its paid journal as they were", async () => {
  const at = await issuedInvoice();
  const paying = onInvoice(at);
  const second = onInvoice(at);
  expect(await capture(paying, INVOICE_TOTAL)).toMatchObject({ kind: "PAID" });

  expect(await capture(second, INVOICE_TOTAL)).toEqual({
    kind: "UNAPPLIED",
    reason: "INVOICE_NOT_PAYABLE",
  });
  expect(await parkedRowOf(second.gatewayPaymentId)).toMatchObject({
    reason: "INVOICE_UNSETTLED",
    amountMinor: INVOICE_TOTAL,
    status: "OPEN",
    gatewayOrderId: second.orderId,
  });
  const [finding] = await findingsOf(second.gatewayPaymentId);
  expect(finding?.context).toMatchObject({
    reason: "INVOICE_UNSETTLED",
    invoiceReason: "INVOICE_NOT_PAYABLE",
    status: "PAID",
  });
  // The capture that paid the invoice is settled, never parked.
  expect(await parkedRowOf(paying.gatewayPaymentId)).toBeNull();
  const before = await invoiceBooks(at.invoiceId);
  expect(before).toMatchObject({
    invoice: { status: "PAID", providerPaymentId: paying.gatewayPaymentId },
    receipts: [
      { reference: paying.gatewayPaymentId, amountPaise: INVOICE_TOTAL },
    ],
    creditNotes: 0,
  });
  expect(before.paidEntries).toHaveLength(2);
  const refundId = gatewayId("rfnd");

  const result = await refundEvent(
    second,
    refundId,
    INVOICE_TOTAL,
    "processed",
  );

  expect(result).not.toBeInstanceOf(DeferSignal);
  expect(await parkedRowOf(second.gatewayPaymentId)).toMatchObject({
    status: "REFUNDED",
    refundedMinor: INVOICE_TOTAL,
  });
  expect(await heldFor(second.gatewayPaymentId)).toBe(0);
  expect(await clearingNetOf(second.gatewayPaymentId, [refundId])).toBe(0);
  expect(await invoiceBooks(at.invoiceId)).toEqual(before);
  expect(await journalKeyed(`invoice-refund:${refundId}`)).toBeNull();
});

it("a capture naming an invoice that does not exist is parked with its row and refunded the same way", async () => {
  const { orgId } = await seedOrg();
  const c = onInvoice({ orgId, invoiceId: randomUUID() });

  expect(await capture(c, 50_000)).toEqual({
    kind: "UNAPPLIED",
    reason: "INVOICE_NOT_FOUND",
  });
  expect(await parkedRowOf(c.gatewayPaymentId)).toEqual({
    reason: "INVOICE_UNSETTLED",
    currency: "INR",
    amountMinor: 50_000,
    refundedMinor: 0,
    status: "OPEN",
    paymentId: null,
    gatewayOrderId: c.orderId,
  });
  expect(await journalKeyed(`unapplied:${c.gatewayPaymentId}`)).toEqual({
    invoiceId: null,
  });
  const [finding] = await findingsOf(c.gatewayPaymentId);
  expect(finding?.context).toMatchObject({
    reason: "INVOICE_UNSETTLED",
    invoiceReason: "INVOICE_NOT_FOUND",
    invoiceId: c.invoiceId,
  });
  const refundId = gatewayId("rfnd");

  const result = await refundEvent(c, refundId, 50_000, "processed");

  expect(result).not.toBeInstanceOf(DeferSignal);
  expect(await parkedRowOf(c.gatewayPaymentId)).toMatchObject({
    status: "REFUNDED",
    refundedMinor: 50_000,
  });
  expect(await heldFor(c.gatewayPaymentId)).toBe(0);
  expect(await clearingNetOf(c.gatewayPaymentId, [refundId])).toBe(0);
});

it("a refund that fails at the bank moves nothing: the ₹1,000 stays parked and the row stays open and listed", async () => {
  const c = await parkedShortCapture();
  const refundId = gatewayId("rfnd");

  const result = await refundEvent(c, refundId, SHORT_CAPTURE, "failed");

  expect(result).not.toBeInstanceOf(DeferSignal);
  expect(await parkedRowOf(c.gatewayPaymentId)).toMatchObject({
    status: "OPEN",
    refundedMinor: 0,
  });
  expect(
    await prisma.parkedCaptureRefund.findUnique({
      where: { gatewayRefundId: refundId },
      select: { status: true },
    }),
  ).toEqual({ status: "FAILED" });
  expect(await journalKeyed(`unapplied-refund:${refundId}`)).toBeNull();
  expect(await heldFor(c.gatewayPaymentId)).toBe(SHORT_CAPTURE);
  expect(await listedFor(c.gatewayPaymentId)).toHaveLength(1);
});

it("the webhook's invoice-payment branch parks a short capture under the gateway order it was taken on", async () => {
  const c = onInvoice(await issuedInvoice());

  await handleOrgPaymentSuccess(
    {
      type: "invoice_payment",
      invoiceId: c.invoiceId,
      organizationId: c.orgId,
    },
    c.gatewayPaymentId,
    SHORT_CAPTURE,
    c.orderId,
  );

  expect(await parkedRowOf(c.gatewayPaymentId)).toMatchObject({
    reason: "INVOICE_UNSETTLED",
    amountMinor: SHORT_CAPTURE,
    gatewayOrderId: c.orderId,
  });
});
