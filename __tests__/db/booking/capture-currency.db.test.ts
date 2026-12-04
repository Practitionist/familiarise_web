/**
 * Every booking order is minted in INR, so a capture taken in another currency never confirms a booking, on
 * Postgres. A buyer holds a ₹500 webinar seat whose hold is still live, and the gateway reports the capture in
 * USD. Each door that confirms a capture (the webhook, verify-signature, the verify poll's sync and both arms of
 * the reconcile pass) leaves the seat held and unpaid, refunds nothing, writes one finding keyed on the gateway
 * payment id, and takes the order out of the reconcile pass so it is not read again.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  afterWork,
  deliverSigned,
  gatewayOrders,
  gatewayRest,
  seatOutcome,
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
import { sessionUser } from "./harness-edges";

jest.mock("next/server", () =>
  jest.requireActual("./harness-webhook").afterCollectorMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/payments/core/razorpay", () =>
  jest.requireActual("./harness-webhook").razorpayClientMock(),
);
jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/payments/webhooks/ensure-channels", () =>
  jest.requireActual("./harness-edges").channelsEnsuredMock(),
);
jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").authHelpersMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-edges").cronLockPassThroughMock(),
);

import { POST as verifySignature } from "../../../app/api/checkout/verify-signature/route";
import { GET as verifyPoll } from "../../../app/api/checkout/verify/route";
import { reconcilePaymentStatus } from "../../../scripts/payments/reconcile-payment-status";
import { cleanupAbandonedPayments } from "../../../scripts/payments/cleanup-abandoned-payments";
import { handleCheckout } from "../../../lib/payments/checkout";

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const MIN = 60_000;
const KEY_SECRET = "dbtier_razorpay_key_secret";
const priorEnv = { ...process.env };
const realFetch = global.fetch;
const gatewayReads = jest.fn(gatewayRest);
beforeAll(() => {
  process.env.RAZORPAY_KEY_ID = "rzp_test_dbtier";
  process.env.RAZORPAY_SECRET = KEY_SECRET;
  global.fetch = gatewayReads as typeof fetch;
});
afterAll(() => {
  process.env.RAZORPAY_KEY_ID = priorEnv.RAZORPAY_KEY_ID;
  process.env.RAZORPAY_SECRET = priorEnv.RAZORPAY_SECRET;
  global.fetch = realFetch;
});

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
  sessionUser.current = { id: seat.buyer.userId, role: "CONSULTEE" };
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
  const signature = crypto
    .createHmac("sha256", KEY_SECRET)
    .update(`${seat.order.paymentIntent}|${seat.paymentId}`)
    .digest("hex");
  await verifySignature(
    new NextRequest("http://localhost/api/checkout/verify-signature", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        razorpay_order_id: seat.order.paymentIntent,
        razorpay_payment_id: seat.paymentId,
        razorpay_signature: signature,
      }),
    }),
  );
  for (const work of afterWork.splice(0)) await work();
}

const verifyPollDoor = (seat: SeatHold) =>
  verifyPoll(
    new NextRequest(
      `http://localhost/api/checkout/verify?payment_intent=${seat.order.paymentIntent}&sync=true`,
    ),
  );

const reconcileDoor = () => reconcilePaymentStatus();

/** The order as the reconcile pass's closed-order arm finds it: closed by the sweep, its capture unrecorded. */
async function reconcileClosedOrderDoor(seat: SeatHold) {
  await prisma.payment.update({
    where: { id: seat.order.id },
    data: { paymentStatus: "EXPIRED" },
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
    await webhookDoor(seat);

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
    // USD minor units are not paise: nothing, not even the gateway fee, is posted to the INR ledger.
    expect(await journalsOf(seat)).toBe(0);

    const readsBefore = readsOf(seat);
    await reconcilePaymentStatus();
    expect(readsOf(seat)).toBe(readsBefore);
  },
);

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

it("a later order.paid that does not say the payment's currency leaves an order parked for USD parked", async () => {
  const seat = await heldSeatPaidInUsd();
  await webhookDoor(seat);
  const captured = gatewayOrders.get(seat.order.paymentIntent);
  if (!captured) throw new Error("no gateway payment for the seat");

  // JSON drops the undefined currency, so the dispatcher falls back to the order's INR.
  await deliverSigned({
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

  expect(await seatOutcome(seat)).toEqual(UNDECIDED);
  const row = await orderRow(seat);
  expect(row).toMatchObject({ paymentStatus: "PENDING", capturedAt: null });
  expect(row.description).toMatch(
    /^REQUIRES_MANUAL_RECOVERY: NOT_INR_CAPTURE_PARKED;/,
  );
  expect(await journalsOf(seat)).toBe(0);
});
