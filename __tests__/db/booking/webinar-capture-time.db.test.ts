/**
 * When the gateway took the money decides a lapsed webinar hold paid across the start, on Postgres. A ₹500
 * webinar starts at 10:00, the hold lapsed at 09:50, the payment started at 09:59, and it is now 10:02.
 * The webhook judges by the signed capture event's own time, on first delivery and on the sweeper's re-drive
 * of the stored row. The doors that fetch the payment know only its start: a stored signed event decides;
 * with none, verify and verify-signature answer pending, and reconcile and recover wait until 15 minutes after
 * the later of the hold's end and the webinar's start, then decide late. Every other case is decided from the
 * start as before.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  afterWork,
  CONFIRMED,
  deliverSigned,
  gatewayOrders,
  gatewayRest,
  redriveStored,
  RELEASED,
  SEAT_PRICE,
  seatOutcome,
  UNDECIDED,
  signWebhooksWithSuiteSecret,
  classHold,
  webinarHold,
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
import { routeCapturedPayment } from "../../../app/api/webhooks/razorpay-dispatch";
import { CaptureTimeUnknownError } from "../../../lib/payments/webhooks/capture-time";
import { reconcilePaymentStatus } from "../../../scripts/payments/reconcile-payment-status";
import { POST as recover } from "../../../app/api/payments/[paymentId]/recover/route";

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const MIN = 60_000;
const KEY_SECRET = "dbtier_razorpay_key_secret";
const priorEnv = { ...process.env };
const realFetch = global.fetch;
beforeAll(() => {
  process.env.RAZORPAY_KEY_ID = "rzp_test_dbtier";
  process.env.RAZORPAY_SECRET = KEY_SECRET;
  global.fetch = gatewayRest as typeof fetch;
});
afterAll(() => {
  process.env.RAZORPAY_KEY_ID = priorEnv.RAZORPAY_KEY_ID;
  process.env.RAZORPAY_SECRET = priorEnv.RAZORPAY_SECRET;
  global.fetch = realFetch;
});

/**
 * A webinar that started two minutes ago (10:00, now 10:02). Offsets are from the start: by default the hold
 * lapsed at 09:50 and the payment started at 09:59.
 */
async function hold(
  at: { startsInMs?: number; heldMs?: number; startedMs?: number } = {},
) {
  const startsAt = new Date(Date.now() + (at.startsInMs ?? -2 * MIN));
  const offset = (ms: number) => new Date(startsAt.getTime() + ms);
  const seat = await webinarHold({
    startsAt,
    expiresAt: offset(at.heldMs ?? -10 * MIN),
    paymentStartedAt: offset(at.startedMs ?? -MIN),
  });
  seatedOn.push(seat.appointmentId);
  sessionUser.current = { id: seat.buyer.userId, role: "CONSULTEE" };
  return { ...seat, offset };
}

const paymentStatus = async (seat: SeatHold) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id: seat.order.id },
      select: { paymentStatus: true },
    })
  ).paymentStatus;

/** The client's return through verify-signature, its after() pipeline run to the end. */
async function returnThroughVerifySignature(seat: SeatHold) {
  const signature = crypto
    .createHmac("sha256", KEY_SECRET)
    .update(`${seat.order.paymentIntent}|${seat.paymentId}`)
    .digest("hex");
  const res = await verifySignature(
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
  return res.json();
}

/** The success page's poll with a gateway sync. */
const pollWithSync = (seat: SeatHold) =>
  verifyPoll(
    new NextRequest(
      `http://localhost/api/checkout/verify?payment_intent=${seat.order.paymentIntent}&sync=true`,
    ),
  );

/** Stores the signed capture event as a delivery that crashed before dispatch. */
const storeSignedCapture = (
  seat: Awaited<ReturnType<typeof hold>>,
  offsetMs: number,
) => deliverSigned(seat.event(seat.offset(offsetMs)), { run: false });

describe("the webhook on a lapsed hold paid across the start", () => {
  it("releases the seat and refunds ₹500 when the gateway captured at 10:01", async () => {
    const seat = await hold();

    await deliverSigned(seat.event(seat.offset(MIN)));

    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });

  it("confirms the seat when the gateway captured at 09:59:30 and the event was delayed", async () => {
    const seat = await hold();

    await deliverSigned(seat.event(seat.offset(-30_000)));

    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
  });

  it.each([
    ["captured at 10:01", MIN, RELEASED],
    ["captured at 09:59:30", -30_000, CONFIRMED],
  ])(
    "decides the same from the stored row when the delivery crashed before dispatch (%s), and a replay changes nothing",
    async (_label, offsetMs, expected) => {
      const seat = await hold();
      const event = seat.event(seat.offset(offsetMs));

      await deliverSigned(event, { run: false });
      await redriveStored(seat.paymentId);
      expect(await seatOutcome(seat)).toEqual(expected);

      await redriveStored(seat.paymentId);
      await deliverSigned(event);
      expect(await seatOutcome(seat)).toEqual(expected);
    },
  );
});

describe("verify-signature on a lapsed hold paid across the start", () => {
  it("answers pending and holds the seat while no signed event is stored, then decides from the stored one; a repeat changes nothing", async () => {
    const seat = await hold();

    expect(await returnThroughVerifySignature(seat)).toMatchObject({
      pendingConfirmation: true,
    });
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);
    expect(await paymentStatus(seat)).toBe("PENDING");

    await storeSignedCapture(seat, MIN);
    await returnThroughVerifySignature(seat);
    expect(await seatOutcome(seat)).toEqual(RELEASED);

    await returnThroughVerifySignature(seat);
    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });
});

describe("the verify poll with a sync on a lapsed hold paid across the start", () => {
  it("answers pending while no signed event is stored, then confirms from a stored capture before the start; a repeat changes nothing", async () => {
    const seat = await hold();

    const pending = await pollWithSync(seat);
    expect(pending.status).toBe(400);
    expect(await pending.json()).toMatchObject({ status: "PENDING" });
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);

    await storeSignedCapture(seat, -30_000);
    expect((await pollWithSync(seat)).status).toBe(200);
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);

    expect((await pollWithSync(seat)).status).toBe(200);
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
  });
});

describe("the reconcile pass on a lapsed hold paid across the start", () => {
  it("leaves it for the webhook inside 15 minutes of the webinar's start, and the webhook decides", async () => {
    const seat = await hold();

    await reconcilePaymentStatus();
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);

    await deliverSigned(seat.event(seat.offset(-30_000)));
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
  });

  it("decides from a stored signed event inside the 15 minutes", async () => {
    const seat = await hold();
    await storeSignedCapture(seat, MIN);

    await reconcilePaymentStatus();
    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });
});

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

/** Gateway refunds the confirmation pipeline asked for on this order. */
const refundCalls = (seat: SeatHold) =>
  (
    jest.requireMock("../../../lib/payments/operations/booking-refund") as {
      refundBookingPayment: jest.Mock;
    }
  ).refundBookingPayment.mock.calls.filter(
    ([args]) => args?.paymentId === seat.order.id,
  ).length;

/** What the buyer was charged: the order's status, its booking journals and the money refunded on it. */
async function charged(seat: SeatHold) {
  return {
    paymentStatus: await paymentStatus(seat),
    bookingJournals: await prisma.ledgerTransaction.count({
      where: { idempotencyKey: `booking:${seat.order.id}` },
    }),
    refundedPaise: (await seatOutcome(seat)).refundedPaise,
    refundCalls: refundCalls(seat),
  };
}

/** 10:00 on the controlled clock, the webinar's start; each case places it so its first door runs near real time. */
let ten = 0;
const at = (minutesFromTen: number) => new Date(ten + minutesFromTen * MIN);
const clockAt = (minutesFromTen: number) =>
  jest.setSystemTime(at(minutesFromTen));

/** A ₹500 hold on a 10:00 webinar ending at `heldUntil`, its payment started at `started`; the clock then reads `now`. */
async function heldOnTheClock(minutes: {
  heldUntil: number;
  started: number;
  now: number;
}) {
  ten = Math.floor(Date.now() / MIN) * MIN - minutes.now * MIN;
  const seat = await webinarHold({
    startsAt: at(0),
    expiresAt: at(minutes.heldUntil),
    paymentStartedAt: at(minutes.started),
  });
  seatedOn.push(seat.appointmentId);
  sessionUser.current = { id: seat.buyer.userId, role: "CONSULTEE" };
  fakeDateAt(at(minutes.now));
  return seat;
}

// A later clock makes every order other suites left behind stale too; each run must still reach this one.
const reconcileEveryStaleOrder = () => reconcilePaymentStatus({ limit: 1_000 });

/** The hold's capture recorded SUCCEEDED by a door that lost the booking link, for the admin recover door. */
async function unlinkedCapture<T extends SeatHold>(seat: T): Promise<T> {
  await prisma.payment.update({
    where: { id: seat.order.id },
    data: {
      paymentStatus: "SUCCEEDED",
      appointmentId: null,
      gatewayPaymentId: seat.paymentId,
      capturedAt: new Date(Date.now() - MIN),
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

const confirmedOnce = {
  paymentStatus: "SUCCEEDED",
  bookingJournals: 1,
  refundedPaise: 0,
  refundCalls: 0,
};
const releasedOnce = {
  paymentStatus: "SUCCEEDED",
  bookingJournals: 0,
  refundedPaise: SEAT_PRICE,
  refundCalls: 1,
};
const heldUncharged = {
  paymentStatus: "PENDING",
  bookingJournals: 0,
  refundedPaise: 0,
  refundCalls: 0,
};

describe("a capture inside the hold whose signed event reaches the inbox after the webinar starts", () => {
  // A ₹500 hold opened at 09:38 lapses at 09:53; the payment started at 09:40 and the gateway captured it at
  // 09:49. The webinar starts at 10:00, the later of the two, so the evidence wait runs until 10:15.
  const heldAndCaptured = () =>
    heldOnTheClock({ heldUntil: -7, started: -20, now: 2 });
  afterEach(() => jest.useRealTimers());

  it("holds the seat with no refund at 10:02, then the delayed signed event confirms it once and replays and reruns change nothing", async () => {
    const seat = await heldAndCaptured();

    await reconcileEveryStaleOrder();
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);
    expect(await charged(seat)).toEqual(heldUncharged);

    clockAt(3);
    const event = seat.event(at(-11));
    await deliverSigned(event, { headerEventId: "evt_dbtier_in_time" });
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
    expect(await charged(seat)).toEqual(confirmedOnce);

    await deliverSigned(event, { headerEventId: "evt_dbtier_in_time" });
    await deliverSigned(event);
    clockAt(20);
    await reconcileEveryStaleOrder();
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
    expect(await charged(seat)).toEqual(confirmedOnce);
  });

  it("still holds the seat at 10:14:59 and releases it with one full refund at 10:15; a rerun and the late in-time event change nothing", async () => {
    const seat = await heldAndCaptured();

    jest.setSystemTime(new Date(at(15).getTime() - 1_000));
    await reconcileEveryStaleOrder();
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);

    clockAt(15);
    await reconcileEveryStaleOrder();
    expect(await seatOutcome(seat)).toEqual(RELEASED);
    expect(await charged(seat)).toEqual(releasedOnce);

    clockAt(16);
    await reconcileEveryStaleOrder();
    await deliverSigned(seat.event(at(-11)));
    expect(await seatOutcome(seat)).toEqual(RELEASED);
    expect(await charged(seat)).toEqual(releasedOnce);
  });

  it("decides a capture the signed event dates after 10:00 at once, inside the wait", async () => {
    const seat = await heldAndCaptured();
    await deliverSigned(seat.event(at(1)), { run: false });

    await reconcileEveryStaleOrder();

    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });
});

describe("a payment started after the webinar's start inside a hold that ends after it", () => {
  // A ₹500 hold opened at 09:55 for a 10:00 webinar ends at 10:10; the payment started at 10:01 and the
  // gateway captured it at 10:02, inside the hold. The wait for its signed event runs from 10:10 to 10:25.
  const paidInsideHold = () =>
    heldOnTheClock({ heldUntil: 10, started: 1, now: 11 });
  afterEach(() => jest.useRealTimers());

  it("reconcile at 10:11 holds the seat with no refund, the signed 10:02 event confirms it once, and replays and a rerun change nothing", async () => {
    const seat = await paidInsideHold();

    await reconcileEveryStaleOrder();
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);
    expect(await charged(seat)).toEqual(heldUncharged);

    clockAt(12);
    const event = seat.event(at(2));
    await deliverSigned(event, { headerEventId: "evt_dbtier_hold_decides" });
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
    expect(await charged(seat)).toEqual(confirmedOnce);

    await deliverSigned(event, { headerEventId: "evt_dbtier_hold_decides" });
    await deliverSigned(event);
    clockAt(30);
    await reconcileEveryStaleOrder();
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
    expect(await charged(seat)).toEqual(confirmedOnce);
  });

  it("reconcile with no signed event still holds the seat at 10:24:59 and releases it with one full refund at 10:25; a rerun changes nothing", async () => {
    const seat = await paidInsideHold();

    jest.setSystemTime(new Date(at(25).getTime() - 1_000));
    await reconcileEveryStaleOrder();
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);

    clockAt(25);
    await reconcileEveryStaleOrder();
    expect(await seatOutcome(seat)).toEqual(RELEASED);
    expect(await charged(seat)).toEqual(releasedOnce);

    clockAt(26);
    await reconcileEveryStaleOrder();
    expect(await charged(seat)).toEqual(releasedOnce);
  });

  it.each([
    ["verify-signature", returnThroughVerifySignature],
    ["the verify poll", pollWithSync],
  ])(
    "%s answers pending at 10:11 and still at 10:25, then confirms from the stored signed 10:02 event",
    async (_door, door) => {
      const seat = await paidInsideHold();

      await door(seat);
      expect(await seatOutcome(seat)).toEqual(UNDECIDED);
      clockAt(25);
      await door(seat);
      expect(await seatOutcome(seat)).toEqual(UNDECIDED);

      await deliverSigned(seat.event(at(2)), { run: false });
      await door(seat);
      expect(await seatOutcome(seat)).toEqual(CONFIRMED);
    },
  );

  it("the recover door asks to retry at 10:11 and at 10:24:59, and releases the seat with a full refund at 10:25", async () => {
    const seat = await unlinkedCapture(await paidInsideHold());

    const first = await recoverSeat(seat);
    jest.setSystemTime(new Date(at(25).getTime() - 1_000));
    const beforeEnd = await recoverSeat(seat);
    expect([first.body.code, beforeEnd.body.code]).toEqual([
      "CAPTURE_IN_PROGRESS",
      "CAPTURE_IN_PROGRESS",
    ]);
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);

    clockAt(25);
    await recoverSeat(seat);
    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });

  it("the recover door confirms at 10:11 from the stored signed 10:02 event", async () => {
    const seat = await unlinkedCapture(await paidInsideHold());
    await deliverSigned(seat.event(at(2)), { run: false });

    expect((await recoverSeat(seat)).status).toBe(200);
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
  });
});

describe("a payment started after both the webinar's start and the hold's end", () => {
  // The hold ended at 10:10 and the payment started at 10:11: late on every door at once, at 10:12.
  afterEach(() => jest.useRealTimers());

  it.each([
    ["verify-signature", returnThroughVerifySignature],
    ["the verify poll", pollWithSync],
    ["reconcile", () => reconcileEveryStaleOrder()],
    [
      "the webhook, signed 10:12",
      (seat: SeatHold) => deliverSigned(seat.event(at(12))),
    ],
  ])("%s releases the seat and refunds", async (_door, door) => {
    const seat = await heldOnTheClock({ heldUntil: 10, started: 11, now: 12 });

    await door(seat);

    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });

  it("the recover door, which reads no start, asks to retry at 10:12 and releases the seat with a full refund at 10:25", async () => {
    const seat = await unlinkedCapture(
      await heldOnTheClock({ heldUntil: 10, started: 11, now: 12 }),
    );

    expect((await recoverSeat(seat)).body.code).toBe("CAPTURE_IN_PROGRESS");
    clockAt(25);
    await recoverSeat(seat);

    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });

  it("the recover door releases the seat at 10:12 from a stored signed 10:12 capture", async () => {
    const seat = await unlinkedCapture(
      await heldOnTheClock({ heldUntil: 10, started: 11, now: 12 }),
    );
    await deliverSigned(seat.event(at(12)), { run: false });

    await recoverSeat(seat);

    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });
});

describe("a door that read no start time for the payment", () => {
  it("does not decide while no signed event is stored, and decides from the stored one", async () => {
    const seat = await hold();
    const capture = () =>
      routeCapturedPayment({
        orderId: seat.order.paymentIntent,
        notes: {},
        amountPaise: seat.order.amount,
        currency: "INR",
        gatewayPaymentId: seat.paymentId,
        captureTime: { kind: "payment_started" },
      });

    await expect(capture()).rejects.toBeInstanceOf(CaptureTimeUnknownError);
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);

    await storeSignedCapture(seat, -30_000);
    await capture();
    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
  });
});

describe("a case the start time already decides, as before", () => {
  it.each([
    ["the payment started after the start", { startedMs: 30_000 }, RELEASED],
    [
      "the webinar has not started",
      { startsInMs: 30 * MIN, heldMs: -32 * MIN, startedMs: -31 * MIN },
      CONFIRMED,
    ],
    ["the hold is still live now", { heldMs: 5 * MIN }, CONFIRMED],
  ])("%s", async (_label, at, expected) => {
    const seat = await hold(at);

    await returnThroughVerifySignature(seat);

    expect(await seatOutcome(seat)).toEqual(expected);
  });
});

/** The doors that read the payment first, each followed by the signed webhook. */
const firstDoors: [string, (seat: SeatHold) => Promise<unknown>][] = [
  ["verify-signature", returnThroughVerifySignature],
  ["the verify poll", pollWithSync],
  ["reconcile", () => reconcilePaymentStatus()],
];

describe("a payment that started inside a hold that lapsed before a capture after the start", () => {
  // Webinar starts 10:00 and it is now 10:02; the hold lapsed at 09:59:30, the payment started at 09:59.
  it.each(firstDoors)(
    "%s first holds the seat undecided, and the webhook's capture at 10:01 releases it",
    async (_door, door) => {
      const seat = await hold({ heldMs: -30_000 });

      await door(seat);
      expect(await seatOutcome(seat)).toEqual(UNDECIDED);

      await deliverSigned(seat.event(seat.offset(MIN)));
      expect(await seatOutcome(seat)).toEqual(RELEASED);
    },
  );

  it("verify-signature first does not seat a class buyer whose enrolment closed after the hold lapsed", async () => {
    const seat = await classHold({
      expiresAt: new Date(Date.now() - 30_000),
      paymentStartedAt: new Date(Date.now() - MIN),
    });
    seatedOn.push(seat.appointmentId);
    sessionUser.current = { id: seat.buyer.userId, role: "CONSULTEE" };

    await returnThroughVerifySignature(seat);

    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });
});

describe("the recover door on an unlinked capture after the start with no signed event", () => {
  afterEach(() => jest.useRealTimers());

  it("asks to retry in a few minutes until 15 minutes after the webinar started, though the order is older", async () => {
    const seat = await unlinkedCapture(await hold());
    fakeDateAt(seat.offset(15 * MIN - 1_000));

    const answer = await recoverSeat(seat);

    expect(answer).toMatchObject({
      status: 409,
      body: { code: "CAPTURE_IN_PROGRESS" },
    });
    expect(JSON.stringify(answer.body)).toMatch(/few minutes/);
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);
  });

  it("releases the seat and refunds at 15 minutes after the webinar started", async () => {
    const seat = await unlinkedCapture(await hold());
    fakeDateAt(seat.offset(15 * MIN));

    const answer = await recoverSeat(seat);

    expect(answer.body.code).not.toBe("CAPTURE_IN_PROGRESS");
    expect(await seatOutcome(seat)).toEqual(RELEASED);
  });
});
