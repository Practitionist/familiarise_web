/**
 * A capture refunded by hand in the Razorpay dashboard before any door confirmed it, on real Postgres:
 *  - `reconcile-payment-status` ends it refunded: the order expires and its hold is released, the capture is
 *    recorded, the hand refund is recorded by its Razorpay id, the rest is refunded once, and nothing confirms;
 *  - the refund-cap, payment-legs and ledger triggers accept every write on the way;
 *  - the refund webhook defers while the row is PENDING and books nothing more after the sweep, so the end
 *    state is the same whichever arrives first;
 *  - a capture refunded in full ends the same way whether the sweep or the abandoned-payment expiry reaches it first;
 *  - a late `payment.captured` webhook reads the payment's refunds at Razorpay and ends it the same way, never
 *    confirming it, and defers while Razorpay cannot answer.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";
import { refundedPaise } from "./harness-refunds.vt";

/** The gateway's refund call; everything else in the module stays real. */
const mockCreateRefund = vi.hoisted(() =>
  vi.fn(async function (params: { amount?: number; receipt?: string }) {
    return {
      refundId: `rfnd_dbtier_${params.receipt}`,
      amount: params.amount ?? 0,
      currency: "INR",
      status: "SUCCEEDED" as const,
    };
  }),
);
vi.mock("../../../lib/payments/index", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/payments/index")>(
    "../../../lib/payments/index",
  )),
  createRefund: (params: { amount?: number; receipt?: string }) =>
    mockCreateRefund(params),
}));
/** The abandoned sweep's order check: a refunded payment is not a live one. */
const mockGatewayOrders = vi.hoisted(
  () => new Map<string, Array<Record<string, unknown>>>(),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  cancelRazorpayOrder: async (orderId: string) =>
    (mockGatewayOrders.get(orderId) ?? []).some((p) =>
      ["authorized", "captured"].includes(String(p.status)),
    )
      ? "has_live_payment"
      : "no_live_payment",
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).chatRevocationMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
/** Every Sentry message, with whether it was an expected one. */
const mockSentryMessages: Array<{ message: string; expected: boolean }> =
  vi.hoisted(() => []);
vi.mock("../../../lib/observability/report", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/observability/report")
  >("../../../lib/observability/report");
  return {
    ...actual,
    reportSentryMessage: (
      message: string,
      opts: Parameters<typeof actual.reportSentryMessage>[1],
    ) => {
      mockSentryMessages.push({ message, expected: !!opts?.expected });
      return actual.reportSentryMessage(message, opts);
    },
  };
});

import { reconcilePaymentStatus } from "../../../scripts/payments/reconcile-payment-status";
import { processRazorpayWebhookEvent } from "../../../app/api/webhooks/razorpay-dispatch";
import { logWebhookEvent } from "../../../lib/webhooks/event-log";
import { cleanupAbandonedPayments } from "../../../scripts/payments/cleanup-abandoned-payments";
import {
  DeferSignal,
  handleRefundCreated,
} from "../../../app/api/webhooks/utils";
import { refundPayment } from "../../../lib/payments/operations/refund";
import { refundDoor } from "./harness-edges.vt";

const PRICE_PAISE = 80_000;
const HAND_REFUND_PAISE = 30_000;

/** What Razorpay answers per order (`/orders/:id`, `/orders/:id/payments`) and per payment (`/payments/:id/refunds`). */
const gatewayRefunds = new Map<string, Array<Record<string, unknown>>>();
const ORDER = /\/v1\/orders\/([^/?]+)$/;
const ORDER_PAYMENTS = /\/v1\/orders\/([^/]+)\/payments$/;
const PAYMENT_REFUNDS = /\/v1\/payments\/([^/?]+)\/refunds/;
const PAYMENT = /\/v1\/payments\/([^/?]+)$/;
/** Razorpay cannot answer a payment read while this is on. */
const mockGatewayDown = { on: false };
const mockFetch = vi.fn(async (input: string | URL) => {
  const url = String(input);
  const payments = ORDER_PAYMENTS.exec(url)?.[1];
  if (payments) {
    const items = mockGatewayOrders.get(decodeURIComponent(payments)) ?? [];
    return new Response(JSON.stringify({ items }), { status: 200 });
  }
  const order = ORDER.exec(url)?.[1];
  if (order) {
    const paid = mockGatewayOrders.has(decodeURIComponent(order));
    return new Response(
      JSON.stringify({ status: paid ? "paid" : "created", notes: {} }),
      { status: 200 },
    );
  }
  const single = PAYMENT.exec(url)?.[1];
  if (single) {
    if (mockGatewayDown.on) return new Response("{}", { status: 503 });
    const payment = [...mockGatewayOrders.values()]
      .flat()
      .find((p) => p.id === decodeURIComponent(single));
    return new Response(JSON.stringify(payment ?? {}), { status: 200 });
  }
  const refunded = PAYMENT_REFUNDS.exec(url)?.[1];
  if (refunded) {
    const items = gatewayRefunds.get(decodeURIComponent(refunded)) ?? [];
    return new Response(JSON.stringify({ items }), { status: 200 });
  }
  return new Response("{}", { status: 404 });
});

/** A direct checkout whose PENDING order Razorpay captured, its webhook lost; the hold window has passed. */
async function capturedCheckout(handRefund: number) {
  const startsAt = futureAt(6, 10);
  const request = await seedOneToOne(
    "consultation",
    await seedHost(),
    await seedConsultee(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "PENDING",
      isTentative: true,
      payment: {
        status: "PENDING",
        amount: PRICE_PAISE,
        expiresAt: new Date(Date.now() - 5 * 60_000),
      },
    },
  );
  const paymentId = request.payment!.id;
  const orderId = request.payment!.paymentIntent;
  await prisma.$executeRaw`UPDATE "Payment" SET "createdAt" = now() - interval '20 minutes' WHERE id = ${paymentId}::uuid`;
  const payId = `pay_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const refundId = `rfnd_dash_${randomUUID().slice(0, 8)}`;
  const inFull = handRefund === PRICE_PAISE;
  mockGatewayOrders.set(orderId, [
    {
      id: payId,
      status: inFull ? "refunded" : "captured",
      captured: true,
      amount: PRICE_PAISE,
      amount_refunded: handRefund,
      currency: "INR",
      notes: {},
    },
  ]);
  gatewayRefunds.set(payId, [
    {
      id: refundId,
      amount: handRefund,
      currency: "INR",
      status: "processed",
      notes: {},
    },
  ]);
  return { request, paymentId, orderId, payId, refundId };
}

/** The refund webhook for the hand refund, through its own handler. */
const refundWebhook = (c: Awaited<ReturnType<typeof capturedCheckout>>) =>
  handleRefundCreated(
    c.refundId,
    c.orderId,
    Number((gatewayRefunds.get(c.payId)![0] as { amount: number }).amount),
    "INR",
    "processed",
    c.payId,
    {},
    true,
  );

/** The capture's own `payment.captured`, delivered late: it carries the payment as captured, nothing refunded. */
async function lateCaptureWebhook(
  c: Awaited<ReturnType<typeof capturedCheckout>>,
) {
  // A real gateway order: a mock one has no payment at Razorpay to read.
  await prisma.payment.update({
    where: { id: c.paymentId },
    data: { isMockPayment: false },
  });
  const capturedAt = Math.floor((Date.now() - 18 * 60_000) / 1000);
  const event = {
    entity: "event",
    account_id: "acc_dbtier",
    event: "payment.captured",
    contains: ["payment"],
    created_at: capturedAt,
    payload: {
      payment: {
        entity: {
          id: c.payId,
          entity: "payment",
          amount: PRICE_PAISE,
          amount_refunded: 0,
          currency: "INR",
          status: "captured",
          order_id: c.orderId,
          method: "card",
          notes: c.request.captureMetadata,
          created_at: capturedAt - 30,
        },
      },
    },
  };
  // Stored first, as the route stores every delivery before it dispatches it.
  const eventId = `payment.captured:${c.payId}:${randomUUID()}`;
  await logWebhookEvent("RAZORPAY", eventId, "payment.captured", event);
  await processRazorpayWebhookEvent(event, "payment.captured", eventId);
}

/** Everything the end state is made of, with the run's own ids taken out. */
async function endState(c: Awaited<ReturnType<typeof capturedCheckout>>) {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: c.paymentId },
    select: {
      paymentStatus: true,
      gatewayPaymentId: true,
      capturedAt: true,
      description: true,
    },
  });
  const refunds = await prisma.refund.findMany({
    where: { paymentId: c.paymentId },
    select: { amountPaise: true, status: true, refundId: true },
    orderBy: { amountPaise: "asc" },
  });
  const ledger = await prisma.ledgerTransaction.findMany({
    where: { paymentId: c.paymentId },
    select: { kind: true },
  });
  const consultation = await prisma.consultation.findUniqueOrThrow({
    where: { id: c.request.consultationId! },
    select: { status: true },
  });
  const occurrence = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: c.request.occurrenceId },
    select: { completionStatus: true, deletedAt: true },
  });
  return {
    paymentStatus: payment.paymentStatus,
    gatewayPaymentIdMatches: payment.gatewayPaymentId === c.payId,
    captured: payment.capturedAt !== null,
    markerOpen: !!payment.description?.startsWith("Auto-refund pending:"),
    refunds: refunds.map((r) => ({
      amountPaise: Number(r.amountPaise),
      status: r.status,
      byHand: r.refundId === c.refundId,
    })),
    ledgerKinds: ledger.map((l) => l.kind).sort(),
    consultation: consultation.status,
    holdReleased:
      occurrence.completionStatus === "CANCELLED" && !!occurrence.deletedAt,
  };
}

describe("a capture refunded by hand before any door confirmed it ends refunded", () => {
  const realFetch = global.fetch;

  beforeAll(() => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_dbtier";
    process.env.RAZORPAY_SECRET = "dbtier_secret";
    global.fetch = mockFetch as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });
  beforeEach(async () => {
    mockGatewayOrders.clear();
    gatewayRefunds.clear();
    mockFetch.mockClear();
    mockCreateRefund.mockClear();
    mockSentryMessages.length = 0;
    mockGatewayDown.on = false;
    refundDoor.refundBookingPayment
      .mockReset()
      .mockImplementation((input: Parameters<typeof refundPayment>[0]) =>
        refundPayment(input),
      );
    // Rows earlier tests and suites left behind leave every cohort, so each test reads only its own.
    await prisma.$executeRaw`UPDATE "Payment" SET "description" = 'REQUIRES_MANUAL_RECOVERY: parked by the hand-refund suite' WHERE "paymentStatus" IN ('PENDING', 'EXPIRED') AND ("description" IS NULL OR NOT starts_with("description", 'REQUIRES_MANUAL_RECOVERY:'))`;
  });

  const refundedInPart = {
    paymentStatus: "SUCCEEDED",
    gatewayPaymentIdMatches: true,
    captured: true,
    markerOpen: false,
    refunds: [
      { amountPaise: HAND_REFUND_PAISE, status: "SUCCEEDED", byHand: true },
      {
        amountPaise: PRICE_PAISE - HAND_REFUND_PAISE,
        status: "SUCCEEDED",
        byHand: false,
      },
    ],
    consultation: "EXPIRED",
    holdReleased: true,
  };

  it("expires the order, releases its hold, records the hand refund, refunds the rest once and alerts once", async () => {
    const c = await capturedCheckout(HAND_REFUND_PAISE);

    const run = await reconcilePaymentStatus();
    const again = await reconcilePaymentStatus();

    expect(run.errors).toEqual([]);
    expect(run.handRefunded).toEqual([c.paymentId]);
    expect(again.handRefunded).toEqual([]);
    expect(await endState(c)).toMatchObject(refundedInPart);
    expect(await refundedPaise(c.paymentId)).toBe(PRICE_PAISE);
    expect(mockCreateRefund).toHaveBeenCalledTimes(1);
    expect(mockCreateRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: PRICE_PAISE - HAND_REFUND_PAISE,
        receipt: `late_capture_${c.payId}`,
      }),
    );
    const alerts = mockSentryMessages.filter((m) =>
      m.message.includes("refunded at Razorpay before"),
    );
    expect(alerts).toEqual([expect.objectContaining({ expected: true })]);
    expect(mockSentryMessages.filter((m) => !m.expected)).toEqual([]);
  });

  it("ends the same way whether the refund webhook or the sweep arrives first", async () => {
    const sweepFirst = await capturedCheckout(HAND_REFUND_PAISE);
    await reconcilePaymentStatus();
    await refundWebhook(sweepFirst);

    const webhookFirst = await capturedCheckout(HAND_REFUND_PAISE);
    const deferred = await refundWebhook(webhookFirst);
    expect(deferred).toBeInstanceOf(DeferSignal);
    expect(await refundedPaise(webhookFirst.paymentId)).toBe(0);
    await reconcilePaymentStatus();
    // The re-drive of the deferred event, once the sweep has closed the row.
    await refundWebhook(webhookFirst);

    const first = await endState(sweepFirst);
    expect(first).toMatchObject(refundedInPart);
    expect(await endState(webhookFirst)).toEqual(first);
    expect(mockCreateRefund).toHaveBeenCalledTimes(2);
  });

  it("ends a capture refunded in full the same way whether the sweep or the abandoned-payment expiry reaches it first", async () => {
    const sweepFirst = await capturedCheckout(PRICE_PAISE);
    const run = await reconcilePaymentStatus();
    expect(run.handRefunded).toEqual([sweepFirst.paymentId]);

    const expiryFirst = await capturedCheckout(PRICE_PAISE);
    expect((await cleanupAbandonedPayments()).errors).toEqual([]);
    expect(
      (
        await prisma.payment.findUniqueOrThrow({
          where: { id: expiryFirst.paymentId },
          select: { paymentStatus: true },
        })
      ).paymentStatus,
    ).toBe("EXPIRED");
    const closedRun = await reconcilePaymentStatus();
    expect(closedRun.handRefunded).toEqual([expiryFirst.paymentId]);

    const first = await endState(sweepFirst);
    expect(first).toMatchObject({
      paymentStatus: "SUCCEEDED",
      captured: true,
      markerOpen: false,
      refunds: [
        { amountPaise: PRICE_PAISE, status: "SUCCEEDED", byHand: true },
      ],
      consultation: "EXPIRED",
      holdReleased: true,
    });
    expect(await endState(expiryFirst)).toEqual(first);
    expect(mockCreateRefund).not.toHaveBeenCalled();
  });
  it("ends a capture the same way when its late payment.captured webhook arrives after the hand refund, and never confirms it", async () => {
    const sweepFirst = await capturedCheckout(HAND_REFUND_PAISE);
    await reconcilePaymentStatus();

    const webhookFirst = await capturedCheckout(HAND_REFUND_PAISE);
    await lateCaptureWebhook(webhookFirst);
    const after = await reconcilePaymentStatus();
    await refundWebhook(webhookFirst);

    expect(after.handRefunded).toEqual([]);
    const first = await endState(sweepFirst);
    expect(first).toMatchObject(refundedInPart);
    expect(await endState(webhookFirst)).toEqual(first);
    expect(mockCreateRefund).toHaveBeenCalledTimes(2);
    const alerts = mockSentryMessages.filter((m) =>
      m.message.includes("refunded at Razorpay before"),
    );
    expect(alerts).toHaveLength(2);
    expect(alerts.every((m) => m.expected)).toBe(true);
    expect(mockSentryMessages.filter((m) => !m.expected)).toEqual([]);
  });

  it("leaves the capture PENDING, unconfirmed and unwritten, while Razorpay cannot say what it refunded", async () => {
    const c = await capturedCheckout(HAND_REFUND_PAISE);
    mockGatewayDown.on = true;

    await lateCaptureWebhook(c);

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: c.paymentId },
      select: { paymentStatus: true, capturedAt: true },
    });
    expect(payment).toEqual({ paymentStatus: "PENDING", capturedAt: null });
    expect(await refundedPaise(c.paymentId)).toBe(0);
    expect(mockSentryMessages.filter((m) => !m.expected)).toEqual([]);
  });
});
