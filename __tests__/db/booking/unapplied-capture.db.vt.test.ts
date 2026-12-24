/**
 * A capture no booking can take is parked once, on Postgres: a ₹500 capture whose order no row names puts its
 * cash in UNAPPLIED_RECEIPTS under the gateway payment id, holds it in one ParkedCapture row, writes one operator
 * finding keyed on that id, is listed once on Stuck work, is never refunded by itself, and a redelivery or the
 * sweeper's re-drive writes nothing new.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import {
  capturedOn,
  deliverSigned,
  gatewayId,
  redriveStored,
  SEAT_PRICE,
  signWebhooksWithSuiteSecret,
  storedCaptureRows,
  unappliedQueueItems,
} from "./harness-webhook.vt";

vi.mock("next/server", async () =>
  (
    await vi.importActual<typeof import("./harness-webhook.vt")>(
      "./harness-webhook.vt",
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
    await vi.importActual<typeof import("./harness-webhook.vt")>(
      "./harness-webhook.vt",
    )
  ).razorpayClientMock(),
);

signWebhooksWithSuiteSecret();

const PRICE_PAISE = SEAT_PRICE;

/** The journal parked under the gateway payment id, as account kind, direction and paise. */
async function parkedJournal(gatewayPaymentId: string) {
  const journal = await prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey: `unapplied:${gatewayPaymentId}` },
    select: {
      kind: true,
      paymentId: true,
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  if (!journal) return null;
  return {
    kind: journal.kind,
    paymentId: journal.paymentId,
    lines: journal.entries
      .map((e) => [e.account.kind, e.direction, Number(e.amountPaise)])
      .sort(),
  };
}

const findings = (gatewayPaymentId: string) =>
  prisma.systemEvent.findMany({
    where: { correlationId: `unapplied-capture:${gatewayPaymentId}` },
    select: { category: true, severity: true, message: true, context: true },
  });

it("parks a ₹500 capture that matches no order once, lists it once, and never re-drives or refunds it", async () => {
  const orderId = gatewayId("order_unmatched");
  const { payment, event } = capturedOn(orderId);

  await deliverSigned(event);
  // Razorpay retries under the same event id; a dashboard replay or a second delivery carries a new one.
  await deliverSigned(event);
  const rows = await storedCaptureRows(payment.id);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row).toMatchObject({ isProcessed: true, error: null });
  }
  await redriveStored(payment.id);

  expect(await parkedJournal(payment.id)).toEqual({
    kind: "UNAPPLIED_RECEIPT",
    paymentId: null,
    lines: [
      ["GATEWAY_CLEARING", "DEBIT", PRICE_PAISE],
      ["UNAPPLIED_RECEIPTS", "CREDIT", PRICE_PAISE],
    ],
  });
  const written = await findings(payment.id);
  expect(written).toHaveLength(1);
  expect(written[0]).toMatchObject({
    category: "PAYMENT",
    severity: "ERROR",
    context: {
      gatewayPaymentId: payment.id,
      orderId,
      amount: PRICE_PAISE,
      currency: "INR",
      reason: "NO_MATCHING_ORDER",
    },
  });
  expect(
    await prisma.payment.count({ where: { gatewayPaymentId: payment.id } }),
  ).toBe(0);
  // One row holds the capture for its refund to source, written with the journal and the finding.
  const held = await prisma.parkedCapture.findMany({
    where: { gatewayPaymentId: payment.id },
    select: {
      gatewayOrderId: true,
      paymentId: true,
      reason: true,
      currency: true,
      amountMinor: true,
      refundedMinor: true,
      status: true,
    },
  });
  expect(held).toHaveLength(1);
  expect(held).toMatchObject([
    {
      gatewayOrderId: orderId,
      paymentId: null,
      reason: "NO_MATCHING_ORDER",
      currency: "INR",
      amountMinor: PRICE_PAISE,
      refundedMinor: 0,
      status: "OPEN",
    },
  ]);

  const listed = (await unappliedQueueItems()).filter(
    (i) => i.id === payment.id,
  );
  expect(listed).toEqual([
    expect.objectContaining({
      state: "No order matches this capture",
      lastError: expect.stringContaining("₹500.00"),
    }),
  ]);
});

it("a capture the old code parked, with only its finding, gets its row on its next delivery and keeps one finding", async () => {
  const orderId = gatewayId("order_unmatched");
  const { payment, event } = capturedOn(orderId);
  await prisma.systemEvent.create({
    data: {
      category: "PAYMENT",
      severity: "ERROR",
      message: `GATEWAY_CAPTURE_UNAPPLIED: ₹500.00 captured as ${payment.id} on order ${orderId} matches no booking order; parked in UNAPPLIED_RECEIPTS.`,
      correlationId: `unapplied-capture:${payment.id}`,
      context: {
        gatewayPaymentId: payment.id,
        orderId,
        paymentId: null,
        amount: PRICE_PAISE,
        currency: "INR",
        reason: "NO_MATCHING_ORDER",
      },
    },
  });

  await deliverSigned(event);

  expect(await findings(payment.id)).toHaveLength(1);
  expect(
    await prisma.parkedCapture.count({
      where: { gatewayPaymentId: payment.id },
    }),
  ).toBe(1);
  expect(
    await prisma.payment.count({ where: { gatewayPaymentId: payment.id } }),
  ).toBe(0);
});
