/**
 * A capture processed after the go-live moment, on real Postgres: the gateway's own time decides whether it is practice
 * money, never the time we got round to it. Without that time an order from before the moment stays practice money and
 * a person is told; an order from before it that was really paid after it is real.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";

vi.mock("../../../lib/digital-products/purchase-email", () => ({
  __esModule: true,
  prepareDigitalProductReceipt: vi.fn(async () => null),
  stageDigitalProductReceipt: vi.fn(async () => []),
  flushDigitalProductReceipt: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/payments/billing/consumer-invoice", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/billing/consumer-invoice")
  >("../../../lib/payments/billing/consumer-invoice")),
  mintConsumerInvoiceBestEffort: vi.fn(async () => undefined),
}));

import { routeCapturedPayment } from "../../../app/api/webhooks/razorpay-dispatch";
import { financialYearPaymentWhere } from "../../../lib/compliance/gst-turnover";
import { isPracticePayment } from "../../../lib/payments/go-live";
import type { CaptureTimeEvidence } from "../../../lib/payments/webhooks/capture-time";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { handleOverageMemberSuccess } from "../../../lib/payments/webhooks/overage-handlers";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost, seedLearner, seedOneToOne } from "./harness";
import { BASE, seedCarvedSeat } from "./harness-overage";

const GO_LIVE = "2026-12-31T00:00:00+05:30";
const BEFORE = new Date("2026-12-30T12:00:00+05:30");
const AFTER = new Date("2026-12-31T12:00:00+05:30");
const PRICE = 100_000;

beforeEach(() => {
  vi.stubEnv("PAYMENTS_LIVE_FROM", GO_LIVE);
});
afterEach(() => vi.unstubAllEnvs());

/** A product order opened at `orderedAt`, captured now with what the gateway says about when. */
async function productSale(orderedAt: Date, captureTime?: CaptureTimeEvidence) {
  const { expertProfileId } = await seedHost();
  const { userId } = await seedLearner();
  const product = await prisma.digitalProduct.create({
    data: {
      expertProfileId,
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: BigInt(PRICE),
      status: "PUBLISHED",
      publishedAt: new Date(),
      assets: {
        create: {
          storageKey: `products/${randomUUID()}.pdf`,
          originalName: "Guide.pdf",
          mimeType: "application/pdf",
          sizeBytes: BigInt(1024),
          status: "VERIFIED",
          verifiedAt: new Date(),
        },
      },
    },
    select: { id: true },
  });
  const orderId = `order_${randomUUID()}`;
  await prisma.digitalProductPurchase.create({
    data: {
      productId: product.id,
      buyerId: userId,
      gatewayOrderId: orderId,
      amountPaise: BigInt(PRICE),
      status: "PENDING",
      createdAt: orderedAt,
    },
  });
  await routeCapturedPayment({
    orderId,
    notes: {
      type: "digital_product_purchase",
      productId: product.id,
      userId,
      originalAmountPaise: String(PRICE),
      taxAmountPaise: "0",
      buyerCountry: "IN",
      gstRegime: "UNREGISTERED",
    },
    amountPaise: PRICE,
    currency: "INR",
    gatewayPaymentId: `pay_${randomUUID()}`,
    method: "upi",
    captureTime,
  });
  return paymentOf(orderId);
}

/** A 1:1 booking whose payment row is from `orderedAt`, captured now. */
async function booking(orderedAt: Date, captureTime?: CaptureTimeEvidence) {
  const startsAt = new Date(Date.now() + 72 * HOUR_MS);
  const held = await seedOneToOne(
    "consultation",
    await seedHost(),
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "PENDING",
      isTentative: true,
      completionStatus: "SCHEDULED",
      payment: {
        status: "PENDING",
        expiresAt: new Date(Date.now() + HOUR_MS),
        amount: PRICE,
      },
    },
  );
  const payment = await prisma.payment.update({
    where: { id: held.payment!.id },
    data: { createdAt: orderedAt },
    select: { paymentIntent: true },
  });
  await handlePaymentSuccess(
    payment.paymentIntent,
    { appointmentType: "CONSULTATION" },
    PRICE,
    `pay_${randomUUID()}`,
    { captureTime, currency: "INR" },
  );
  return paymentOf(payment.paymentIntent);
}

const paymentOf = (paymentIntent: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { paymentIntent },
    select: {
      id: true,
      paymentStatus: true,
      capturedAt: true,
      createdAt: true,
      _count: { select: { earnings: true } },
    },
  });
const unprovenNotes = (paymentId: string) =>
  prisma.systemEvent.count({
    where: {
      severity: "WARN",
      message: { startsWith: "CAPTURE_TIME_UNPROVEN" },
      context: { path: ["payableId"], equals: paymentId },
    },
  });

const signed = (at: Date): CaptureTimeEvidence => ({
  kind: "signed_event",
  at,
});
const started = (at?: Date): CaptureTimeEvidence => ({
  kind: "payment_started",
  ...(at ? { at } : {}),
});

it.each([
  ["a product sale", productSale],
  ["a booking", booking],
] as const)(
  "%s taken before the moment and processed after it is practice money",
  async (_name, sale) => {
    const payment = await sale(BEFORE, signed(BEFORE));
    expect(payment).toMatchObject({
      paymentStatus: "SUCCEEDED",
      capturedAt: BEFORE,
      _count: { earnings: 1 },
    });
    expect(isPracticePayment(payment)).toBe(true);
  },
);

it.each([
  ["a product order", productSale],
  ["a booking's order", booking],
] as const)(
  "%s from before the moment that was really paid after it is real money",
  async (_name, sale) => {
    for (const time of [signed(AFTER), started(AFTER)]) {
      const payment = await sale(BEFORE, time);
      expect(payment.paymentStatus).toBe("SUCCEEDED");
      expect(isPracticePayment(payment)).toBe(false);
    }
  },
);

it("an order from before the moment with no gateway time stays practice money, and a person is told", async () => {
  const payment = await booking(BEFORE, undefined);
  expect(isPracticePayment(payment)).toBe(true);
  expect(await unprovenNotes(payment.id)).toBe(1);
  // Dated just before the moment, so the 48-hour clock does not start days ago.
  expect(payment.capturedAt).toEqual(new Date(new Date(GO_LIVE).getTime() - 1));
});

it("an order from after the moment needs no gateway time", async () => {
  const payment = await productSale(new Date(), undefined);
  expect(isPracticePayment(payment)).toBe(false);
});

/** A member's extra charge opened before the moment, paid as `captureTime` says; `inTurnover` is whether GST counts it. */
async function extraCharge(captureTime: CaptureTimeEvidence, paidPaise = BASE) {
  const { sideId, sideOrder } = await seedCarvedSeat("WALLET");
  await prisma.payment.update({
    where: { id: sideId },
    data: { createdAt: BEFORE },
    select: { id: true },
  });
  await handleOverageMemberSuccess(
    sideOrder,
    paidPaise,
    `pay_${randomUUID()}`,
    "upi",
    captureTime,
  );
  const counted = await prisma.payment.count({
    where: {
      AND: [
        { id: sideId },
        financialYearPaymentWhere(new Date("2026-04-01T00:00:00+05:30")),
      ],
    },
  });
  return { ...(await paymentOf(sideOrder)), inTurnover: counted === 1 };
}

it("a member's extra charge counts in the GST turnover by when it was paid, not by when it was asked for", async () => {
  expect(await extraCharge(signed(AFTER))).toMatchObject({
    paymentStatus: "SUCCEEDED",
    inTurnover: true,
  });
  expect(await extraCharge(signed(BEFORE))).toMatchObject({
    paymentStatus: "SUCCEEDED",
    capturedAt: BEFORE,
    inTurnover: false,
  });
});

it("an extra charge paid with the wrong amount is dated by its payment too", async () => {
  const payment = await extraCharge(signed(BEFORE), BASE - 100);
  expect(payment).toMatchObject({
    paymentStatus: "SUCCEEDED",
    capturedAt: BEFORE,
  });
});
