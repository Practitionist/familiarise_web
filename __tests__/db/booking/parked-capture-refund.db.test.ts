/**
 * A refund of a parked capture, made at the gateway, on Postgres. A ₹500 capture no order names is parked in
 * UNAPPLIED_RECEIPTS and listed on Stuck work; its refund event, or refund discovery when the event is lost,
 * reverses that entry once and closes the row, which keeps its finding. A capture parked for not being in INR is
 * refunded in its own currency and touches no rupee entry. A redelivery adds nothing, and a refund that fails
 * moves nothing.
 */
import prisma from "../../../lib/prisma";
import {
  capturedOn,
  deliverSigned,
  gatewayId,
  gatewayOrders,
  gatewayRefund,
  refundEventOf,
  SEAT_PRICE,
  signWebhooksWithSuiteSecret,
  storedRefundRows,
  unappliedQueueItems,
  webinarHold,
} from "./harness-webhook";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import { gatewayReads } from "./harness-edges";

jest.mock("next/server", () =>
  jest.requireActual("./harness-webhook").afterCollectorMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/payments/core/razorpay", () => ({
  ...jest.requireActual("./harness-webhook").razorpayClientMock(),
  listRazorpayRefundsCreatedBetween: (...a: unknown[]) =>
    jest.requireActual("./harness-edges").gatewayReads.listRefunds(...a),
}));
jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/payments/webhooks/ensure-channels", () =>
  jest.requireActual("./harness-edges").channelsEnsuredMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);

import { discoverGatewayRefunds } from "../../../lib/payments/discovery/refund-discovery";

signWebhooksWithSuiteSecret();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const MIN = 60_000;

/** What UNAPPLIED_RECEIPTS holds across every capture: credits less debits, in paise. */
async function unappliedHeldPaise(): Promise<number> {
  const sums = await prisma.ledgerEntry.groupBy({
    by: ["direction"],
    where: { account: { kind: "UNAPPLIED_RECEIPTS" } },
    _sum: { amountPaise: true },
  });
  const of = (direction: "CREDIT" | "DEBIT") =>
    Number(sums.find((s) => s.direction === direction)?._sum.amountPaise ?? 0);
  return of("CREDIT") - of("DEBIT");
}

/** Journals posted since `since` that take money out of UNAPPLIED_RECEIPTS. */
const reversalsSince = (since: Date) =>
  prisma.ledgerTransaction.count({
    where: {
      postedAt: { gte: since },
      entries: {
        some: {
          direction: "DEBIT",
          account: { kind: "UNAPPLIED_RECEIPTS" },
        },
      },
    },
  });

const findingsOf = (gatewayPaymentId: string) =>
  prisma.systemEvent.findMany({
    where: { correlationId: `unapplied-capture:${gatewayPaymentId}` },
    orderBy: { createdAt: "asc" },
    select: { message: true, context: true },
  });

const listedFor = async (gatewayPaymentId: string) =>
  (await unappliedQueueItems()).filter((i) => i.id === gatewayPaymentId);

/** Every stored delivery of the refund was handled: none deferred for a re-drive, none errored. */
async function expectHandled(gatewayRefundId: string, deliveries: number) {
  const rows = await storedRefundRows(gatewayRefundId);
  expect(rows).toHaveLength(deliveries);
  for (const row of rows) {
    expect(row).toMatchObject({ processed: true, error: null });
  }
}

/** A ₹500 capture on an order no row names, parked and listed; `held` is what UNAPPLIED_RECEIPTS held before it. */
async function parkedRupeeCapture() {
  const held = await unappliedHeldPaise();
  const { payment, event } = capturedOn(gatewayId("order_unmatched"));
  await deliverSigned(event);
  expect(await unappliedHeldPaise()).toBe(held + SEAT_PRICE);
  expect(await listedFor(payment.id)).toHaveLength(1);
  return { payment, held };
}

/** The finding is kept, still naming the capture it was written for. */
async function expectFindingKept(gatewayPaymentId: string, reason: string) {
  const [first] = await findingsOf(gatewayPaymentId);
  expect(first?.context).toMatchObject({ gatewayPaymentId, reason });
}

beforeEach(() => {
  gatewayReads.listRefunds.mockReset();
});

it("a full ₹500 refund made at the gateway dashboard reverses the parked entry once and closes the row; redeliveries and a late created event add nothing", async () => {
  const { payment, held } = await parkedRupeeCapture();
  const since = new Date();
  const refund = gatewayRefund(payment, SEAT_PRICE, "processed");
  const processed = refundEventOf(payment, refund);

  await deliverSigned(processed, { headerEventId: "evt_refund_retry_1" });
  // Razorpay's retry keeps the event id; a dashboard replay carries a new one.
  await deliverSigned(processed, { headerEventId: "evt_refund_retry_1" });
  await deliverSigned(processed);
  await deliverSigned(refundEventOf(payment, { ...refund, status: "pending" }));

  await expectHandled(refund.id, 3);
  expect(await unappliedHeldPaise()).toBe(held);
  expect(await reversalsSince(since)).toBe(1);
  expect(await listedFor(payment.id)).toEqual([]);
  await expectFindingKept(payment.id, "NO_MATCHING_ORDER");
  // The closed finding names the gateway refund that returned the money.
  expect(
    (await findingsOf(payment.id)).some((f) => f.message.includes(refund.id)),
  ).toBe(true);
});

it("a refund that fails at the bank moves nothing: the ₹500 stays parked and the row stays listed", async () => {
  const { payment, held } = await parkedRupeeCapture();
  const since = new Date();
  const created = gatewayRefund(payment, SEAT_PRICE, "pending");

  await deliverSigned(refundEventOf(payment, created));
  await deliverSigned(refundEventOf(payment, { ...created, status: "failed" }));

  await expectHandled(created.id, 2);
  expect(await unappliedHeldPaise()).toBe(held + SEAT_PRICE);
  expect(await reversalsSince(since)).toBe(0);
  expect(await listedFor(payment.id)).toHaveLength(1);
});

it("a partial ₹200 refund at the dashboard reverses ₹200 and keeps the row listed; the ₹300 refund that follows reverses the rest and closes it", async () => {
  const { payment, held } = await parkedRupeeCapture();
  const since = new Date();
  const partial = gatewayRefund(payment, 20_000, "processed");
  const rest = gatewayRefund(payment, 30_000, "processed");

  await deliverSigned(refundEventOf(payment, partial));
  expect(await unappliedHeldPaise()).toBe(held + 30_000);
  expect(await listedFor(payment.id)).toHaveLength(1);

  await deliverSigned(refundEventOf(payment, rest));
  await deliverSigned(refundEventOf(payment, rest));

  await expectHandled(partial.id, 1);
  await expectHandled(rest.id, 2);
  expect(await unappliedHeldPaise()).toBe(held);
  expect(await reversalsSince(since)).toBe(2);
  expect(await listedFor(payment.id)).toEqual([]);
  await expectFindingKept(payment.id, "NO_MATCHING_ORDER");
});

it("a dashboard refund whose event never arrives is found by refund discovery and closes the row the same way; the late event adds nothing", async () => {
  const { payment, held } = await parkedRupeeCapture();
  const since = new Date();
  const refund = gatewayRefund(payment, SEAT_PRICE, "processed");
  gatewayReads.listRefunds.mockResolvedValue([refund]);

  await discoverGatewayRefunds(() => false);
  expect(await unappliedHeldPaise()).toBe(held);
  expect(await listedFor(payment.id)).toEqual([]);

  await deliverSigned(refundEventOf(payment, refund));
  await expectHandled(refund.id, 1);
  expect(await unappliedHeldPaise()).toBe(held);
  expect(await reversalsSince(since)).toBe(1);
  await expectFindingKept(payment.id, "NO_MATCHING_ORDER");
});

/** A ₹500 webinar seat whose capture the gateway reports in USD, parked on its order. */
async function parkedUsdCapture(orderStatus: "PENDING" | "EXPIRED") {
  const seat = await webinarHold({
    startsAt: new Date(Date.now() + 120 * MIN),
    expiresAt: new Date(Date.now() + 5 * MIN),
    paymentStartedAt: new Date(Date.now() - MIN),
  });
  seatedOn.push(seat.appointmentId);
  const captured = gatewayOrders.get(seat.order.paymentIntent);
  if (!captured) throw new Error("no gateway payment for the seat");
  captured.currency = "USD";
  await deliverSigned(seat.event(new Date()));
  if (orderStatus === "EXPIRED") {
    // The abandoned sweep lapses the hold on its own clock.
    await prisma.payment.update({
      where: { id: seat.order.id },
      data: { paymentStatus: "EXPIRED" },
    });
  }
  expect(await listedFor(seat.paymentId)).toHaveLength(1);
  return { seat, captured };
}

it.each(["PENDING", "EXPIRED"] as const)(
  "a USD capture parked on an order left %s: its dashboard refund in USD closes the row, books no Refund row and touches no rupee entry",
  async (orderStatus) => {
    const { seat, captured } = await parkedUsdCapture(orderStatus);
    const since = new Date();
    const refund = gatewayRefund(captured, captured.amount, "processed");

    await deliverSigned(refundEventOf(captured, refund));
    await deliverSigned(refundEventOf(captured, refund));

    await expectHandled(refund.id, 2);
    expect(
      await prisma.ledgerTransaction.count({
        where: { postedAt: { gte: since } },
      }),
    ).toBe(0);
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
