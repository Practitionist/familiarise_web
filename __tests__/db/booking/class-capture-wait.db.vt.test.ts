/**
 * When the gateway took the money decides a lapsed class hold paid across the enrolment close, on Postgres. A
 * ₹8,000 class closes enrolment when session 1 starts at 10:00; the seat was held 09:50 to 10:05 and the payment
 * started at 09:57. The webhook judges by the signed capture event's own time. The doors that fetch the payment
 * know only its start: a stored signed event decides; with none, verify and verify-signature answer pending, and
 * reconcile and recover wait until 15 minutes after the later of the hold's end and the enrolment close.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  atTheDoors,
  charged,
  chargedOnce,
  pollWithSync,
  reconcileEveryStaleOrder,
  recoverSeat,
  returnThroughVerifySignature,
  tenOClock,
  unlinkedCapture,
} from "./harness-capture-doors.vt";
import {
  classSeatHold,
  deliverSigned,
  gatewayKeysForSuite,
  seatOutcome,
  signWebhooksWithSuiteSecret,
  type SeatHold,
} from "./harness-webhook.vt";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import { refundOnRowsEachTest } from "./harness-refunds.vt";

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
gatewayKeysForSuite();
const seatedOn = closeUnpaidSeatOrdersAfterAll();
afterEach(() => vi.useRealTimers());

const CLASS_PRICE = 800_000;

/** 10:00 on the controlled clock, when session 1 starts and enrolment closes. */
const { at, clockAt, placeNowAt } = tenOClock();

/** The ₹8,000 seat held 09:50 to 10:05, its payment started at `started` (09:57 by default); the clock then reads `now`. */
async function heldOnTheClock(minutes: { started?: number; now: number }) {
  placeNowAt(minutes.now);
  const seat = await classSeatHold({
    price: CLASS_PRICE,
    startsAt: at(0),
    heldFrom: at(-10),
    expiresAt: at(5),
    paymentStartedAt: at(minutes.started ?? -3),
  });
  return atTheDoors(seat, seatedOn, at(minutes.now));
}

/** The seat captured at 09:58, recorded by a door that lost the booking link; the clock reads 10:06. */
const unlinkedAtSix = async () =>
  unlinkedCapture(await heldOnTheClock({ now: 6 }), at(-2));

/** The seat, the order's status, its booking journals and the money refunded on it. */
const outcome = async (seat: SeatHold) => ({
  seats: (await seatOutcome(seat)).seats,
  ...(await charged(seat)),
});

const once = chargedOnce(CLASS_PRICE);
const confirmedOnce = { seats: ["CONFIRMED"], ...once.confirmedOnce };
const releasedOnce = { seats: ["CANCELLED"], ...once.releasedOnce };
const heldUncharged = { seats: ["HELD"], ...once.heldUncharged };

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
    const seat = await unlinkedAtSix();

    expect((await recoverSeat(seat)).body.code).toBe("CAPTURE_IN_PROGRESS");
    expect((await outcome(seat)).seats).toEqual(["HELD"]);

    await deliverSigned(seat.event(at(-2)), { run: false });
    expect((await recoverSeat(seat)).status).toBe(200);
    expect((await outcome(seat)).seats).toEqual(["CONFIRMED"]);
  });

  it("with no signed event, reconcile still holds the seat at 10:19:59 and releases it with one full refund at 10:20; a rerun and the late event change nothing", async () => {
    const seat = await heldOnTheClock({ now: 6 });

    vi.setSystemTime(new Date(at(20).getTime() - 1_000));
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
    const seat = await unlinkedAtSix();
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
