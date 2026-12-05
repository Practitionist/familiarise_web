/**
 * When the gateway took the money decides a lapsed class hold paid across the enrolment close, on Postgres. A
 * ₹8,000 class closes enrolment when session 1 starts at 10:00; the seat was held 09:50 to 10:05 and the payment
 * started at 09:57. The webhook judges by the signed capture event's own time. The doors that fetch the payment
 * know only its start: a stored signed event decides; with none, verify and verify-signature answer pending, and
 * reconcile and recover wait until 15 minutes after the later of the hold's end and the enrolment close.
 */
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  afterWork,
  classSeatHold,
  deliverSigned,
  gatewayKeysForSuite,
  gatewayOrders,
  seatOutcome,
  signedReturnRequest,
  signWebhooksWithSuiteSecret,
  syncPollRequest,
  type SeatHold,
} from "./harness-webhook";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import { refundOnRowsEachTest } from "./harness-refunds";
import { opsAdmin, sessionUser } from "./harness-edges";
import { seedUser } from "../seed";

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
jest.mock("../../../lib/auth-helpers", () => {
  const edges = jest.requireActual("./harness-edges");
  return {
    ...edges.authHelpersMock(),
    requireBackofficeSurface: edges.opsAdminAuthMock().requireBackofficeSurface,
  };
});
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
import { POST as recover } from "../../../app/api/payments/[paymentId]/recover/route";

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
gatewayKeysForSuite();
const seatedOn = closeUnpaidSeatOrdersAfterAll();
afterEach(() => jest.useRealTimers());

const MIN = 60_000;
const CLASS_PRICE = 800_000;

/** Only Date is faked: the database driver's timers and microtasks stay real. */
const fakeDateAt = (now: Date) =>
  jest.useFakeTimers({
    now,
    doNotFake: [
      "hrtime",
      "nextTick",
      "performance",
      "queueMicrotask",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  });

/** 10:00 on the controlled clock, when session 1 starts and enrolment closes. */
let ten = 0;
const at = (minutesFromTen: number) => new Date(ten + minutesFromTen * MIN);
const clockAt = (minutesFromTen: number) =>
  jest.setSystemTime(at(minutesFromTen));

/** The ₹8,000 seat held 09:50 to 10:05, its payment started at `started` (09:57 by default); the clock then reads `now`. */
async function heldOnTheClock(minutes: { started?: number; now: number }) {
  ten = Math.floor(Date.now() / MIN) * MIN - minutes.now * MIN;
  const seat = await classSeatHold({
    price: CLASS_PRICE,
    startsAt: at(0),
    heldFrom: at(-10),
    expiresAt: at(5),
    paymentStartedAt: at(minutes.started ?? -3),
  });
  seatedOn.push(seat.appointmentId);
  sessionUser.current = { id: seat.buyer.userId, role: "CONSULTEE" };
  fakeDateAt(at(minutes.now));
  return seat;
}

// A later clock makes every order other suites left behind stale too; each run must still reach this one.
const reconcileEveryStaleOrder = () => reconcilePaymentStatus({ limit: 1_000 });

/** The client's return through verify-signature, its after() pipeline run to the end. */
async function returnThroughVerifySignature(seat: SeatHold) {
  const res = await verifySignature(signedReturnRequest(seat));
  for (const work of afterWork.splice(0)) await work();
  return res.json();
}

/** The success page's poll with a gateway sync. */
const pollWithSync = (seat: SeatHold) => verifyPoll(syncPollRequest(seat));

/** The hold's capture recorded SUCCEEDED by a door that lost the booking link, for the admin recover door. */
async function unlinkedCapture<T extends SeatHold>(seat: T): Promise<T> {
  await prisma.payment.update({
    where: { id: seat.order.id },
    data: {
      paymentStatus: "SUCCEEDED",
      appointmentId: null,
      gatewayPaymentId: seat.paymentId,
      capturedAt: at(-2),
    },
  });
  opsAdmin.id = (await seedUser("ADMIN")).userId;
  return seat;
}

const recoverSeat = async (seat: SeatHold) => {
  const res = await recover(
    new NextRequest(`http://localhost/api/payments/${seat.order.id}/recover`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        metadata: gatewayOrders.get(seat.order.paymentIntent)?.notes,
        reason: "lost link",
      }),
    }),
    { params: Promise.resolve({ paymentId: seat.order.id }) },
  );
  return { status: res.status, body: await res.json() };
};

/** Gateway refunds the confirmation pipeline asked for on this order. */
const refundCalls = (seat: SeatHold) =>
  (
    jest.requireMock("../../../lib/payments/operations/booking-refund") as {
      refundBookingPayment: jest.Mock;
    }
  ).refundBookingPayment.mock.calls.filter(
    ([args]) => args?.paymentId === seat.order.id,
  ).length;

/** The seat, the order's status, its booking journals and the money refunded on it. */
async function outcome(seat: SeatHold) {
  const { seats, refundedPaise } = await seatOutcome(seat);
  const order = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.order.id },
    select: { paymentStatus: true },
  });
  return {
    seats,
    paymentStatus: order.paymentStatus,
    bookingJournals: await prisma.ledgerTransaction.count({
      where: { idempotencyKey: `booking:${seat.order.id}` },
    }),
    refundedPaise,
    refundCalls: refundCalls(seat),
  };
}

const confirmedOnce = {
  seats: ["CONFIRMED"],
  paymentStatus: "SUCCEEDED",
  bookingJournals: 1,
  refundedPaise: 0,
  refundCalls: 0,
};
const releasedOnce = {
  seats: ["CANCELLED"],
  paymentStatus: "SUCCEEDED",
  bookingJournals: 0,
  refundedPaise: CLASS_PRICE,
  refundCalls: 1,
};
const heldUncharged = {
  seats: ["HELD"],
  paymentStatus: "PENDING",
  bookingJournals: 0,
  refundedPaise: 0,
  refundCalls: 0,
};

describe("a class capture at 09:58 inside a hold that lapsed at 10:05, after enrolment closed at 10:00", () => {
  it("reconcile at 10:06 holds the seat with no refund, then the signed 09:58 event confirms it once; a replay and a rerun change nothing", async () => {
    const seat = await heldOnTheClock({ now: 6 });

    await reconcileEveryStaleOrder();
    expect(await outcome(seat)).toEqual(heldUncharged);

    clockAt(7);
    const event = seat.event(at(-2));
    await deliverSigned(event, { headerEventId: "evt_dbtier_class_in_hold" });
    expect(await outcome(seat)).toEqual(confirmedOnce);

    await deliverSigned(event, { headerEventId: "evt_dbtier_class_in_hold" });
    await deliverSigned(event);
    clockAt(30);
    await reconcileEveryStaleOrder();
    expect(await outcome(seat)).toEqual(confirmedOnce);
  });

  it("the signed 09:58 event at 10:06 confirms it once, and reconcile after it changes nothing", async () => {
    const seat = await heldOnTheClock({ now: 6 });

    await deliverSigned(seat.event(at(-2)));
    expect(await outcome(seat)).toEqual(confirmedOnce);

    clockAt(7);
    await reconcileEveryStaleOrder();
    expect(await outcome(seat)).toEqual(confirmedOnce);
  });

  it.each([
    ["verify-signature", returnThroughVerifySignature],
    ["the verify poll", pollWithSync],
  ])(
    "%s answers pending at 10:06 and still at 10:20, then confirms once from the stored signed 09:58 event",
    async (_door, door) => {
      const seat = await heldOnTheClock({ now: 6 });

      await door(seat);
      expect(await outcome(seat)).toEqual(heldUncharged);
      clockAt(20);
      await door(seat);
      expect(await outcome(seat)).toEqual(heldUncharged);

      await deliverSigned(seat.event(at(-2)), { run: false });
      await door(seat);
      expect(await outcome(seat)).toEqual(confirmedOnce);
    },
  );

  it("the recover door asks to retry at 10:06, then confirms from the stored signed 09:58 event", async () => {
    const seat = await unlinkedCapture(await heldOnTheClock({ now: 6 }));

    expect((await recoverSeat(seat)).body.code).toBe("CAPTURE_IN_PROGRESS");
    expect((await outcome(seat)).seats).toEqual(["HELD"]);

    await deliverSigned(seat.event(at(-2)), { run: false });
    expect((await recoverSeat(seat)).status).toBe(200);
    expect((await outcome(seat)).seats).toEqual(["CONFIRMED"]);
  });

  it("with no signed event, reconcile still holds the seat at 10:19:59 and releases it with one full refund at 10:20; a rerun and the late event change nothing", async () => {
    const seat = await heldOnTheClock({ now: 6 });

    jest.setSystemTime(new Date(at(20).getTime() - 1_000));
    await reconcileEveryStaleOrder();
    expect(await outcome(seat)).toEqual(heldUncharged);

    clockAt(20);
    await reconcileEveryStaleOrder();
    expect(await outcome(seat)).toEqual(releasedOnce);

    clockAt(21);
    await reconcileEveryStaleOrder();
    await deliverSigned(seat.event(at(-2)));
    expect(await outcome(seat)).toEqual(releasedOnce);
  });

  it("the recover door releases the seat with a full refund at 10:20 with no signed event", async () => {
    const seat = await unlinkedCapture(await heldOnTheClock({ now: 6 }));
    clockAt(20);

    await recoverSeat(seat);

    expect((await outcome(seat)).seats).toEqual(["CANCELLED"]);
    expect((await outcome(seat)).refundedPaise).toBe(CLASS_PRICE);
  });

  it("three fetch doors racing at 10:06 all wait, and reconcile racing the signed event at 10:07 confirms it once", async () => {
    const seat = await heldOnTheClock({ now: 6 });

    await Promise.all([
      reconcileEveryStaleOrder(),
      pollWithSync(seat),
      returnThroughVerifySignature(seat),
    ]);
    expect(await outcome(seat)).toEqual(heldUncharged);

    clockAt(7);
    await Promise.all([
      reconcileEveryStaleOrder(),
      deliverSigned(seat.event(at(-2))),
    ]);
    expect(await outcome(seat)).toEqual(confirmedOnce);
  });
});

describe("a class capture at 10:06, after the hold lapsed at 10:05", () => {
  it("reconcile at 10:07 holds the seat, then the signed 10:06 event releases it with one full refund", async () => {
    const seat = await heldOnTheClock({ now: 7 });

    await reconcileEveryStaleOrder();
    expect(await outcome(seat)).toEqual(heldUncharged);

    await deliverSigned(seat.event(at(6)));
    expect(await outcome(seat)).toEqual(releasedOnce);

    clockAt(30);
    await reconcileEveryStaleOrder();
    expect(await outcome(seat)).toEqual(releasedOnce);
  });

  it("the signed 10:06 event first releases it with one full refund, and reconcile after it changes nothing", async () => {
    const seat = await heldOnTheClock({ now: 7 });

    await deliverSigned(seat.event(at(6)));
    expect(await outcome(seat)).toEqual(releasedOnce);

    clockAt(8);
    await reconcileEveryStaleOrder();
    expect(await outcome(seat)).toEqual(releasedOnce);
  });

  it("a payment started at 10:05:30, after both the hold and the close, is released by reconcile at once", async () => {
    const seat = await heldOnTheClock({ started: 5.5, now: 7 });

    await reconcileEveryStaleOrder();

    expect(await outcome(seat)).toEqual(releasedOnce);
  });
});
