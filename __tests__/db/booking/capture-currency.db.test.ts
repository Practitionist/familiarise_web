/**
 * Every booking order is minted in INR, so a capture taken in another currency never confirms a booking, on
 * Postgres. A buyer holds a ₹500 webinar seat whose hold is still live, and the gateway reports the capture in
 * USD. Each door that confirms a capture (the webhook, verify-signature, the verify poll's sync and both arms of
 * the reconcile pass) leaves the seat held and unpaid, refunds nothing, writes one finding keyed on the gateway
 * payment id, and takes the order out of the reconcile pass so it is not read again.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-capture-doors";
import { newId } from "../../../lib/ids/new-id";
import prisma from "../../../lib/prisma";
import {
  afterWork,
  deliverSigned,
  gatewayOrders,
  gatewayKeysForSuite,
  gatewayRest,
  seatOutcome,
  signedReturnRequest,
  syncPollRequest,
  signWebhooksWithSuiteSecret,
  UNDECIDED,
  webinarHold,
  CONFIRMED,
  type SeatHold,
} from "./harness-webhook";
import {
  closeUnpaidSeatOrdersAfterAll,
  seatCheckoutInput,
  seedSeatBuyer,
} from "./harness-seats";
import { refundOnRowsEachTest } from "./harness-refunds";
import { NOT_INR_CAPTURE_MARKER } from "../../../lib/payments/webhooks/unapplied-capture";
import { sessionUser } from "./harness-edges";

import { POST as verifySignature } from "../../../app/api/checkout/verify-signature/route";
import { GET as verifyPoll } from "../../../app/api/checkout/verify/route";
import { reconcilePaymentStatus } from "../../../scripts/payments/reconcile-payment-status";
import { cleanupAbandonedPayments } from "../../../scripts/payments/cleanup-abandoned-payments";
import { handleCheckout } from "../../../lib/payments/checkout";
import {
  openOrderTargetOf,
  ownOpenOrderHolds,
} from "../../../lib/payments/checkout/order-reuse";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const MIN = 60_000;
/** Names this run's left-behind orders apart from any other run's. */
const seat0 = Date.now().toString(36);
const gatewayReads = vi.fn(gatewayRest);
gatewayKeysForSuite(gatewayReads as typeof fetch);

/**
 * A ₹500 webinar seat two hours ahead, its hold live for five more minutes, captured at the gateway in
 * `currency` with a fee of 1,180 (180 of it tax) on the payment entity.
 */
async function heldSeatCapturedIn(currency: string) {
  const startsAt = new Date(Date.now() + 120 * MIN);
  const seat = await webinarHold({
    startsAt,
    expiresAt: new Date(Date.now() + 5 * MIN),
    paymentStartedAt: new Date(Date.now() - MIN),
  });
  seatedOn.push(seat.appointmentId);
  sessionUser.current = { id: seat.buyer.userId, role: "LEARNER" };
  const captured = gatewayOrders.get(seat.order.paymentIntent);
  if (!captured) throw new Error("no gateway payment for the seat");
  Object.assign(captured, { currency, fee: 1180, tax: 180 });
  return seat;
}

const heldSeatPaidInUsd = () => heldSeatCapturedIn("USD");

/** Every journal a capture could post: its parked cash and its gateway fee. */
const journalsOf = (seat: SeatHold) =>
  prisma.ledgerTransaction.count({
    where: {
      idempotencyKey: {
        in: [
          `unapplied:${seat.paymentId}`,
          `unapplied:${seat.order.id}`,
          `gatewayfee:${seat.paymentId}`,
        ],
      },
    },
  });

const webhookDoor = (seat: SeatHold) => deliverSigned(seat.event(new Date()));

async function verifySignatureDoor(seat: SeatHold) {
  await verifySignature(signedReturnRequest(seat));
  for (const work of afterWork.splice(0)) await work();
}

const verifyPollDoor = (seat: SeatHold) => verifyPoll(syncPollRequest(seat));

const reconcileDoor = () => reconcilePaymentStatus();

/**
 * The order as the reconcile pass's closed-order arm finds it: closed by the sweep, its capture unrecorded. The arm
 * reads oldest first and a pass is bounded, so the order is closed 71 hours ago, inside the 72-hour window: it leads
 * the arm's cohort whatever closed orders other suites left behind.
 */
async function reconcileClosedOrderDoor(seat: SeatHold) {
  await prisma.payment.update({
    where: { id: seat.order.id },
    data: {
      paymentStatus: "EXPIRED",
      lastReconciledAt: null,
      updatedAt: new Date(Date.now() - 71 * 60 * MIN),
    },
  });
  await reconcilePaymentStatus();
}

const orderRow = (seat: SeatHold) =>
  prisma.payment.findUniqueOrThrow({
    where: { id: seat.order.id },
    select: { paymentStatus: true, description: true, capturedAt: true },
  });

const readsOf = (seat: SeatHold) =>
  gatewayReads.mock.calls.filter(([url]) =>
    String(url).includes(seat.order.paymentIntent),
  ).length;

/** The order parked for its USD capture: seat held, row unconfirmed and marked, one finding, no journal. */
async function expectParkedForUsd(
  seat: SeatHold,
  status: "PENDING" | "EXPIRED",
) {
  expect(await seatOutcome(seat)).toEqual(UNDECIDED);
  const row = await orderRow(seat);
  expect(row).toMatchObject({ paymentStatus: status, capturedAt: null });
  expect(row.description).toMatch(
    /^REQUIRES_MANUAL_RECOVERY: NOT_INR_CAPTURE_PARKED; capture pay_\w+ was taken in USD/,
  );
  const findings = await prisma.systemEvent.findMany({
    where: { correlationId: `unapplied-capture:${seat.paymentId}` },
    select: { context: true, message: true },
  });
  expect(findings).toEqual([
    {
      // The operator reads the amount in the capture's own currency.
      message: expect.stringContaining(
        `USD 500.00 captured as ${seat.paymentId}`,
      ),
      context: expect.objectContaining({
        gatewayPaymentId: seat.paymentId,
        paymentId: seat.order.id,
        amount: 50_000,
        currency: "USD",
        reason: "NOT_INR",
      }),
    },
  ]);
  expect(
    await prisma.parkedCapture.findUnique({
      where: { gatewayPaymentId: seat.paymentId },
      select: { paymentId: true, reason: true, currency: true, status: true },
    }),
  ).toEqual({
    paymentId: seat.order.id,
    reason: "NOT_INR",
    currency: "USD",
    status: "OPEN",
  });
  // USD minor units are not paise: nothing, not even the gateway fee, is posted to the INR ledger.
  expect(await journalsOf(seat)).toBe(0);
}

it.each([
  ["the webhook", "PENDING", webhookDoor],
  ["verify-signature", "PENDING", verifySignatureDoor],
  ["the verify poll's sync", "PENDING", verifyPollDoor],
  ["the reconcile pass", "PENDING", reconcileDoor],
  [
    "the reconcile pass's closed-order arm",
    "EXPIRED",
    reconcileClosedOrderDoor,
  ],
] as const)(
  "%s never confirms a capture taken in USD: the seat stays held, nothing is refunded, one finding, and the reconcile pass stops reading it",
  async (_door, status, door) => {
    const seat = await heldSeatPaidInUsd();

    await door(seat);
    await expectParkedForUsd(seat, status);

    // The webhook's own delivery of the same capture changes nothing.
    await webhookDoor(seat);
    await expectParkedForUsd(seat, status);

    const readsBefore = readsOf(seat);
    await reconcilePaymentStatus();
    expect(readsOf(seat)).toBe(readsBefore);
  },
);

it("the closed-order arm reaches the order however many older closed orders other suites left behind", async () => {
  const buyer = await seedSeatBuyer();
  const leftBehind = Array.from({ length: 60 }, (_, i) => ({
    id: newId(),
    amountPaise: BigInt(0),
    originalAmountPaise: BigInt(0),
    paymentMethod: "CARD" as const,
    paymentIntent: `order_left_behind_${seat0}_${i}`,
    paymentGateway: "RAZORPAY" as const,
    paymentStatus: "EXPIRED" as const,
    userId: buyer.userId,
  }));
  await prisma.payment.createMany({ data: leftBehind });
  // Closed an hour ago: older than an order this case closes now, and inside the arm's 72-hour window.
  const aged = await prisma.payment.updateMany({
    where: { id: { in: leftBehind.map((p) => p.id) } },
    data: { updatedAt: new Date(Date.now() - 60 * MIN) },
  });
  // More than one pass's worth of older closed orders waits ahead of this case's order.
  expect(aged.count).toBe(60);
  try {
    const seat = await heldSeatPaidInUsd();

    await reconcileClosedOrderDoor(seat);

    await expectParkedForUsd(seat, "EXPIRED");
  } finally {
    await prisma.payment.updateMany({
      where: { id: { in: leftBehind.map((p) => p.id) } },
      data: { paymentStatus: "FAILED" },
    });
  }
});

it("a hold paid in USD still lapses on its own clock: the seat goes back on sale, nothing is refunded, and the capture stays parked", async () => {
  const seat = await heldSeatPaidInUsd();
  await prisma.webinar.update({
    where: { id: seat.webinar.webinarId },
    data: { maxParticipants: 1 },
  });
  await webhookDoor(seat);
  // The hold's clock runs out.
  await prisma.payment.update({
    where: { id: seat.order.id },
    data: { expiresAt: new Date(Date.now() - MIN) },
  });

  await cleanupAbandonedPayments();
  await webhookDoor(seat);
  await reconcilePaymentStatus();

  expect(await seatOutcome(seat)).toEqual({
    seats: ["CANCELLED"],
    refundedPaise: 0,
  });
  const row = await orderRow(seat);
  expect(row).toMatchObject({ paymentStatus: "EXPIRED", capturedAt: null });
  expect(row.description).toMatch(
    /^REQUIRES_MANUAL_RECOVERY: NOT_INR_CAPTURE_PARKED;/,
  );
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `unapplied-capture:${seat.paymentId}` },
    }),
  ).toBe(1);
  expect(await journalsOf(seat)).toBe(0);

  // The webinar's one seat sells to the next buyer.
  const nextBuyer = await seedSeatBuyer();
  await handleCheckout(
    seatCheckoutInput(seat.webinar, `capture-currency-${seat.paymentId}`),
    nextBuyer.userId,
  );
  expect(
    await prisma.appointmentParticipant.findMany({
      where: { appointmentId: seat.appointmentId, userId: nextBuyer.userId },
      select: { status: true },
    }),
  ).toEqual([{ status: "HELD" }]);
});

it("a buyer who checks out again before that hold lapses gets an order they can pay, and the capture stays parked", async () => {
  const seat = await heldSeatPaidInUsd();
  await webhookDoor(seat);
  const parked = { status: "OPEN", currency: "USD" };
  const parkedRow = () =>
    prisma.parkedCapture.findUnique({
      where: { gatewayPaymentId: seat.paymentId },
      select: { status: true, currency: true },
    });
  expect(await parkedRow()).toEqual(parked);

  const again = await handleCheckout(
    seatCheckoutInput(seat.webinar, `again-${seat.order.id}`),
    seat.buyer.userId,
  );

  expect(again.orderId).not.toBe(seat.order.paymentIntent);
  const order = await prisma.payment.findFirstOrThrow({
    where: { userId: seat.buyer.userId, paymentIntent: again.orderId },
    select: { paymentStatus: true, description: true, expiresAt: true },
  });
  expect(order).toMatchObject({ paymentStatus: "PENDING", description: null });
  expect(order.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 10 * MIN);
  expect(await parkedRow()).toEqual(parked);

  // The closed order's row carries no marker now, and this late delivery names no currency.
  expect(
    await handlePaymentSuccess(
      seat.order.paymentIntent,
      {},
      50_000,
      seat.paymentId,
    ),
  ).toBe("parked_not_inr");
  expect(await parkedRow()).toEqual(parked);
  expect(await journalsOf(seat)).toBe(0);
});

it("the order parked for its USD capture still counts as the buyer's own hold, so its credit and code use are priced as free", async () => {
  const seat = await heldSeatPaidInUsd();
  await webhookDoor(seat);
  const code = await prisma.discountCode.create({
    data: {
      code: `PARKED${newId().slice(-8).toUpperCase()}`,
      description: "Ten percent",
      discountType: "PERCENTAGE",
      percentBps: 1_000,
    },
  });
  await prisma.payment.update({
    where: { id: seat.order.id },
    data: { discountCodeId: code.id },
  });
  const target = openOrderTargetOf(
    seatCheckoutInput(seat.webinar, `holds-${seat.order.id}`),
    seat.buyer.userId,
    null,
    null,
  );
  expect(await ownOpenOrderHolds(prisma, target!)).toMatchObject({
    paymentId: null,
    discountCodeIds: [code.id],
  });
});

it("a capture reported in lower-case inr is an INR capture and confirms the seat", async () => {
  const seat = await heldSeatCapturedIn("inr");

  await webhookDoor(seat);

  expect(await seatOutcome(seat)).toEqual(CONFIRMED);
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `unapplied-capture:${seat.paymentId}` },
    }),
  ).toBe(0);
});

/** A signed `order.paid` for the seat's capture whose payment entity names no currency, as JSON drops an undefined one. */
function orderPaidWithoutCurrency(seat: SeatHold) {
  const captured = gatewayOrders.get(seat.order.paymentIntent);
  if (!captured) throw new Error("no gateway payment for the seat");
  return deliverSigned({
    entity: "event",
    account_id: "acc_dbtier",
    event: "order.paid",
    contains: ["payment", "order"],
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      payment: { entity: { ...captured, currency: undefined } },
      order: {
        entity: {
          id: seat.order.paymentIntent,
          amount: captured.amount,
          currency: "INR",
          status: "paid",
          notes: captured.notes,
        },
      },
    },
  });
}

it("a later order.paid that does not say the payment's currency leaves an order parked for USD parked", async () => {
  const seat = await heldSeatPaidInUsd();
  await webhookDoor(seat);

  // The dispatcher falls back to the order's INR.
  await orderPaidWithoutCurrency(seat);

  expect(await seatOutcome(seat)).toEqual(UNDECIDED);
  const row = await orderRow(seat);
  expect(row).toMatchObject({ paymentStatus: "PENDING", capturedAt: null });
  expect(row.description).toMatch(
    /^REQUIRES_MANUAL_RECOVERY: NOT_INR_CAPTURE_PARKED;/,
  );
  expect(await journalsOf(seat)).toBe(0);
});

describe("a capture parked by the code before the ParkedCapture table, which left only its marker and finding", () => {
  /** What the old parking door wrote for the seat's USD capture: the order's marker and the finding, no row. */
  async function parkedByOldCode(seat: SeatHold) {
    await prisma.payment.update({
      where: { id: seat.order.id },
      data: {
        description: `${NOT_INR_CAPTURE_MARKER}; capture ${seat.paymentId} was taken in USD, not INR; parked for an operator, booking not confirmed.`,
      },
    });
    await prisma.systemEvent.create({
      data: {
        category: "PAYMENT",
        severity: "ERROR",
        message: `GATEWAY_CAPTURE_UNAPPLIED: USD 500.00 captured as ${seat.paymentId} on order ${seat.order.paymentIntent} was taken in USD, not INR, on booking payment ${seat.order.id}; not posted to the INR ledger.`,
        correlationId: `unapplied-capture:${seat.paymentId}`,
        context: {
          gatewayPaymentId: seat.paymentId,
          orderId: seat.order.paymentIntent,
          paymentId: seat.order.id,
          amount: 50_000,
          currency: "USD",
          reason: "NOT_INR",
        },
      },
    });
  }

  const parkedRowOf = (seat: SeatHold) =>
    prisma.parkedCapture.findUnique({
      where: { gatewayPaymentId: seat.paymentId },
      select: { paymentId: true, reason: true, currency: true, status: true },
    });

  it("an order.paid for it that names no currency leaves the seat held, and the capture gets its row", async () => {
    const seat = await heldSeatPaidInUsd();
    await parkedByOldCode(seat);

    await orderPaidWithoutCurrency(seat);

    expect(await seatOutcome(seat)).toEqual(UNDECIDED);
    expect(await orderRow(seat)).toMatchObject({
      paymentStatus: "PENDING",
      capturedAt: null,
    });
    expect(await parkedRowOf(seat)).toEqual({
      paymentId: seat.order.id,
      reason: "NOT_INR",
      currency: "USD",
      status: "OPEN",
    });
    // The row materialised here takes its id from uuidv7(): the version digit is 7.
    expect(
      await prisma.parkedCapture.findUniqueOrThrow({
        where: { gatewayPaymentId: seat.paymentId },
        select: { id: true },
      }),
    ).toEqual({ id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/) });
    expect(
      await prisma.systemEvent.count({
        where: { correlationId: `unapplied-capture:${seat.paymentId}` },
      }),
    ).toBe(1);
    expect(await journalsOf(seat)).toBe(0);
  });

  it("a payment.captured for it that names no currency is refused by its schema and confirms nothing", async () => {
    const seat = await heldSeatPaidInUsd();
    await parkedByOldCode(seat);
    const event = seat.event(new Date());
    const entity = event.payload.payment.entity;

    await deliverSigned({
      ...event,
      payload: { payment: { entity: { ...entity, currency: undefined } } },
    });

    expect(await seatOutcome(seat)).toEqual(UNDECIDED);
    expect(await journalsOf(seat)).toBe(0);
  });

  it("a separate INR capture on the same order still confirms the seat", async () => {
    const seat = await heldSeatPaidInUsd();
    await parkedByOldCode(seat);
    const event = seat.event(new Date());
    const entity = event.payload.payment.entity;
    const inrPaymentId = `pay_${seat.paymentId.slice(4, 10)}inr${Date.now().toString(36)}`;
    // Razorpay holds the INR capture too, so the capture door's read of it answers.
    const usdCapture = gatewayOrders.get(seat.order.paymentIntent)!;
    gatewayOrders.set(seat.order.paymentIntent, {
      ...usdCapture,
      id: inrPaymentId,
      currency: "INR",
    });

    await deliverSigned({
      ...event,
      payload: {
        payment: {
          entity: { ...entity, id: inrPaymentId, currency: "INR" },
        },
      },
    });

    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
    expect(await parkedRowOf(seat)).toMatchObject({ status: "OPEN" });
  });
});
