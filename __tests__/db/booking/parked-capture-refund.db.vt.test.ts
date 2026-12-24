/**
 * A refund of a parked capture, made at the gateway, on Postgres. A ₹500 capture no order names is parked in
 * UNAPPLIED_RECEIPTS and listed on Stuck work; its refund event, or refund discovery when the event is lost,
 * reverses that entry once and closes the row, which keeps its finding. A capture parked for not being in INR is
 * refunded in its own currency and touches no rupee entry. A redelivery adds nothing, and a refund that fails
 * moves nothing. Two deliveries racing apply one refund once, Postgres refuses an over-refund, and a refund of a
 * payment that is not parked takes the path it always took.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import {
  capturedOn,
  deliverSigned,
  gatewayId,
  gatewayRefund,
  refundEventOf,
  SEAT_PRICE,
  signWebhooksWithSuiteSecret,
  storedRefundRows,
} from "./harness-webhook.vt";
import {
  expectFindingKept,
  expectHandled,
  findingsOf,
  listedFor,
  parkedRupeeCapture,
  parkedUsdCapture,
  heldFor,
  reversalsOf,
  rupeeJournalsOf,
} from "./harness-parked.vt";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import { seedConsultee } from "./harness";
import { gatewayReads } from "./harness-edges.vt";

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
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await (
    await vi.importActual<typeof import("./harness-webhook.vt")>(
      "./harness-webhook.vt",
    )
  ).razorpayClientMock()),
  listRazorpayRefundsCreatedBetween: async (...a: unknown[]) =>
    (
      await vi.importActual<typeof import("./harness-edges.vt")>(
        "./harness-edges.vt",
      )
    ).gatewayReads.listRefunds(...a),
}));
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);

import { discoverGatewayRefunds } from "../../../lib/payments/discovery/refund-discovery";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";

signWebhooksWithSuiteSecret();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

beforeEach(() => {
  gatewayReads.listRefunds.mockReset();
});

it("a full ₹500 refund made at the gateway dashboard reverses the parked entry once and closes the row; redeliveries and a late created event add nothing", async () => {
  const { payment } = await parkedRupeeCapture();
  const refund = gatewayRefund(payment, SEAT_PRICE, "processed");
  const processed = refundEventOf(payment, refund);

  await deliverSigned(processed, { headerEventId: "evt_refund_retry_1" });
  // Razorpay's retry keeps the event id; a dashboard replay carries a new one.
  await deliverSigned(processed, { headerEventId: "evt_refund_retry_1" });
  await deliverSigned(processed);
  await deliverSigned(refundEventOf(payment, { ...refund, status: "pending" }));

  await expectHandled(refund.id, 3);
  expect(await heldFor(payment.id)).toBe(0);
  expect(await reversalsOf(payment.id)).toBe(1);
  expect(await listedFor(payment.id)).toEqual([]);
  await expectFindingKept(payment.id, "NO_MATCHING_ORDER");
  // The closed finding names the gateway refund that returned the money.
  expect(
    (await findingsOf(payment.id)).some((f) => f.message.includes(refund.id)),
  ).toBe(true);
});

it("a later report that a different refund failed leaves a refunded capture closed as it was", async () => {
  const { payment } = await parkedRupeeCapture();
  const refund = gatewayRefund(payment, SEAT_PRICE, "processed");
  await deliverSigned(refundEventOf(payment, refund));
  const closed = await prisma.parkedCapture.findUniqueOrThrow({
    where: { gatewayPaymentId: payment.id },
    select: { status: true, closedAt: true },
  });

  await deliverSigned(
    refundEventOf(payment, gatewayRefund(payment, SEAT_PRICE, "failed")),
  );

  expect(
    await prisma.parkedCapture.findUniqueOrThrow({
      where: { gatewayPaymentId: payment.id },
      select: { status: true, closedAt: true },
    }),
  ).toEqual(closed);
  const closures = (await findingsOf(payment.id)).filter((f) =>
    f.message.startsWith("GATEWAY_CAPTURE_REFUNDED"),
  );
  expect(closures).toHaveLength(1);
  expect(closures[0].message).toContain(refund.id);
  expect(await heldFor(payment.id)).toBe(0);
});

it("a refund that fails at the bank moves nothing: the ₹500 stays parked and the row stays listed", async () => {
  const { payment } = await parkedRupeeCapture();
  const created = gatewayRefund(payment, SEAT_PRICE, "pending");

  await deliverSigned(refundEventOf(payment, created));
  await deliverSigned(refundEventOf(payment, { ...created, status: "failed" }));

  await expectHandled(created.id, 2);
  expect(await heldFor(payment.id)).toBe(SEAT_PRICE);
  expect(await reversalsOf(payment.id)).toBe(0);
  expect(await listedFor(payment.id)).toHaveLength(1);
});

it("a partial ₹200 refund at the dashboard reverses ₹200 and keeps the row listed; the ₹300 refund that follows reverses the rest and closes it", async () => {
  const { payment } = await parkedRupeeCapture();
  const partial = gatewayRefund(payment, 20_000, "processed");
  const rest = gatewayRefund(payment, 30_000, "processed");

  await deliverSigned(refundEventOf(payment, partial));
  expect(await heldFor(payment.id)).toBe(30_000);
  expect(await listedFor(payment.id)).toHaveLength(1);

  await deliverSigned(refundEventOf(payment, rest));
  await deliverSigned(refundEventOf(payment, rest));

  await expectHandled(partial.id, 1);
  await expectHandled(rest.id, 2);
  expect(await heldFor(payment.id)).toBe(0);
  expect(await reversalsOf(payment.id)).toBe(2);
  expect(await listedFor(payment.id)).toEqual([]);
  await expectFindingKept(payment.id, "NO_MATCHING_ORDER");
});

it("a dashboard refund whose event never arrives is found by refund discovery and closes the row the same way; the late event adds nothing", async () => {
  const { payment } = await parkedRupeeCapture();
  const refund = gatewayRefund(payment, SEAT_PRICE, "processed");
  gatewayReads.listRefunds.mockResolvedValue([refund]);

  await discoverGatewayRefunds(() => false);
  expect(await heldFor(payment.id)).toBe(0);
  expect(await listedFor(payment.id)).toEqual([]);

  await deliverSigned(refundEventOf(payment, refund));
  await expectHandled(refund.id, 1);
  expect(await heldFor(payment.id)).toBe(0);
  expect(await reversalsOf(payment.id)).toBe(1);
  await expectFindingKept(payment.id, "NO_MATCHING_ORDER");
});

it("a refund the bank fails whose event never arrives is found by refund discovery, which reopens the row", async () => {
  const { payment } = await parkedRupeeCapture();
  const refund = gatewayRefund(payment, SEAT_PRICE, "pending");
  await deliverSigned(refundEventOf(payment, refund));
  expect(await listedFor(payment.id)).toEqual([
    expect.objectContaining({
      action: expect.objectContaining({ step: "waiting" }),
    }),
  ]);
  gatewayReads.listRefunds.mockResolvedValue([{ ...refund, status: "failed" }]);

  await discoverGatewayRefunds(() => false);

  expect(await listedFor(payment.id)).toEqual([
    expect.objectContaining({
      state: "No order matches this capture",
      action: expect.objectContaining({ step: "first_attempt" }),
    }),
  ]);
  expect(await heldFor(payment.id)).toBe(SEAT_PRICE);
});

it.each(["PENDING", "EXPIRED"] as const)(
  "a USD capture parked on an order left %s: its dashboard refund in USD closes the row, books no Refund row and touches no rupee entry",
  async (orderStatus) => {
    const { seat, captured } = await parkedUsdCapture(orderStatus, seatedOn);
    const refund = gatewayRefund(captured, captured.amount, "processed");

    await deliverSigned(refundEventOf(captured, refund));
    await deliverSigned(refundEventOf(captured, refund));

    await expectHandled(refund.id, 2);
    expect(await rupeeJournalsOf(seat.paymentId)).toBe(0);
    expect(
      await prisma.refund.count({ where: { paymentId: seat.order.id } }),
    ).toBe(0);
    // A refund of the parked capture is matched, never recorded as a stray.
    expect(
      await prisma.systemEvent.count({
        where: { correlationId: `refund-unmatched:${refund.id}` },
      }),
    ).toBe(0);
    expect(await listedFor(seat.paymentId)).toEqual([]);
    await expectFindingKept(seat.paymentId, "NOT_INR");
  },
);

it("two deliveries of one processed refund racing each other apply it once", async () => {
  const { payment } = await parkedRupeeCapture();
  const refund = gatewayRefund(payment, SEAT_PRICE, "processed");
  const deliver = () =>
    handleRefundCreated(
      refund.id,
      payment.order_id,
      SEAT_PRICE,
      "INR",
      "processed",
      payment.id,
      {},
      true,
    );

  // Each delivery runs the webhook's handler in its own Serializable transaction, at the same time.
  await Promise.all([deliver(), deliver()]);
  await deliverSigned(refundEventOf(payment, refund));

  expect(await heldFor(payment.id)).toBe(0);
  expect(await reversalsOf(payment.id)).toBe(1);
  expect(
    await prisma.parkedCaptureRefund.count({
      where: { gatewayRefundId: refund.id },
    }),
  ).toBe(1);
  expect(await listedFor(payment.id)).toEqual([]);
});

it("a speed change on a parked capture's refund is handled, not deferred", async () => {
  const { payment } = await parkedRupeeCapture();
  const refund = gatewayRefund(payment, SEAT_PRICE, "pending");
  await deliverSigned(refundEventOf(payment, refund));

  await deliverSigned({
    ...refundEventOf(payment, { ...refund, speed_processed: "instant" }),
    event: "refund.speed_changed",
  });

  const rows = await storedRefundRows(refund.id);
  expect(rows.map((r) => r.eventId.split(":")[0]).sort()).toEqual([
    "refund.created",
    "refund.speed_changed",
  ]);
  await expectHandled(refund.id, 2);
});

describe("a refund of a payment that is not parked takes the path it always took", () => {
  it("a refund of a gateway payment nothing holds is still deferred", async () => {
    const { payment } = capturedOn(gatewayId("order_unparked"));
    const refund = gatewayRefund(payment, SEAT_PRICE, "processed");

    await deliverSigned(refundEventOf(payment, refund));

    const [row] = await storedRefundRows(refund.id);
    expect(row).toMatchObject({ isProcessed: false, error: null });
    expect(
      await prisma.parkedCaptureRefund.count({
        where: { gatewayRefundId: refund.id },
      }),
    ).toBe(0);
  });

  it("a refund of a booking's captured payment is recorded on its Refund row", async () => {
    const { payment } = capturedOn(gatewayId("order_booked"));
    const buyer = await seedConsultee();
    const row = await prisma.payment.create({
      data: {
        amountPaise: BigInt(SEAT_PRICE),
        originalAmountPaise: BigInt(SEAT_PRICE),
        paymentMethod: "CARD",
        paymentIntent: payment.order_id,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        gatewayPaymentId: payment.id,
        userId: buyer.userId,
        legs: { create: { source: "CARD", amountPaise: BigInt(SEAT_PRICE) } },
      },
    });
    const refund = gatewayRefund(payment, 20_000, "pending");

    await deliverSigned(refundEventOf(payment, refund));

    await expectHandled(refund.id, 1);
    expect(
      await prisma.refund.findMany({
        where: { paymentId: row.id },
        select: { refundId: true, status: true },
      }),
    ).toEqual([{ refundId: refund.id, status: "PENDING" }]);
    expect(
      await prisma.parkedCaptureRefund.count({
        where: { gatewayRefundId: refund.id },
      }),
    ).toBe(0);
  });
});

describe("the go-live backfill", () => {
  /** The one-off statement the owner runs before the deploy and again after it; safe to run any number of times. */
  const BACKFILL = `INSERT INTO "ParkedCapture" ("id","gatewayPaymentId","gatewayOrderId","paymentId","reason","currency","amountMinor","createdAt","updatedAt") SELECT DISTINCT ON (e."correlationId") uuidv7(), substring(e."correlationId" FROM 19), COALESCE(e."context"->>'orderId',''), (e."context"->>'paymentId')::uuid, (e."context"->>'reason')::"ParkedCaptureReason", e."context"->>'currency', (e."context"->>'amount')::bigint, e."createdAt", now() FROM "SystemEvent" e WHERE e."correlationId" LIKE 'unapplied-capture:%' AND e."context" ? 'reason' ORDER BY e."correlationId", e."createdAt" ON CONFLICT ("gatewayPaymentId") DO NOTHING`;

  it("gives a capture parked by the old code, which wrote only its finding, one open row however often it runs, and leaves a parked capture's row as it is", async () => {
    const legacy = gatewayId("pay");
    const orderId = gatewayId("order_legacy");
    // What the parking door wrote before the table existed: the finding alone.
    await prisma.systemEvent.create({
      data: {
        category: "PAYMENT",
        severity: "ERROR",
        message: `GATEWAY_CAPTURE_UNAPPLIED: ₹500.00 captured as ${legacy}`,
        correlationId: `unapplied-capture:${legacy}`,
        context: {
          gatewayPaymentId: legacy,
          orderId,
          paymentId: null,
          amount: SEAT_PRICE,
          currency: "INR",
          reason: "NO_MATCHING_ORDER",
        },
      },
    });
    const { payment: refunded } = await parkedRupeeCapture();
    await deliverSigned(
      refundEventOf(refunded, gatewayRefund(refunded, SEAT_PRICE, "processed")),
    );

    await prisma.$executeRawUnsafe(BACKFILL);
    await prisma.$executeRawUnsafe(BACKFILL);

    const rows = await prisma.parkedCapture.findMany({
      where: { gatewayPaymentId: { in: [legacy, refunded.id] } },
      select: {
        gatewayPaymentId: true,
        gatewayOrderId: true,
        paymentId: true,
        reason: true,
        currency: true,
        amountMinor: true,
        status: true,
      },
      orderBy: { gatewayPaymentId: "asc" },
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.gatewayPaymentId === legacy)).toMatchObject({
      gatewayOrderId: orderId,
      paymentId: null,
      reason: "NO_MATCHING_ORDER",
      currency: "INR",
      amountMinor: SEAT_PRICE,
      status: "OPEN",
    });
    expect(rows.find((r) => r.gatewayPaymentId === refunded.id)).toMatchObject({
      status: "REFUNDED",
    });
    expect(await listedFor(legacy)).toHaveLength(1);
  });
});
