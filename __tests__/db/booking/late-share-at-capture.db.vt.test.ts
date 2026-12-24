/**
 * What a class payment taken after its hold lapsed gives back is decided by the
 * class as it stood when the gateway took the money, on Postgres through the
 * signed webhook. Two ₹4,000 sessions, session 1 at 10:00, the seat held to
 * 10:05 and captured at 10:06; the event is processed after session 1 changed.
 */
import { afterEach, expect, it, vi } from "vitest";
import {
  atTheDoors,
  reconcileEveryStaleOrder,
  tenOClock,
} from "./harness-capture-doors.vt";
import {
  classSeatHold,
  deliverSigned,
  gatewayKeysForSuite,
  seatOutcome,
  signWebhooksWithSuiteSecret,
} from "./harness-webhook.vt";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import { refundOnRowsEachTest } from "./harness-refunds.vt";
import { sweepNow } from "./harness-guard-races.vt";
import prisma from "../../../lib/prisma";

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
gatewayKeysForSuite();
const seatedOn = closeUnpaidSeatOrdersAfterAll();
afterEach(() => vi.useRealTimers());

const PRICE = 800_000;
const { at, clockAt, placeNowAt } = tenOClock();

/** The seat, on a class joinable until its session `lateJoinUntilSession`, with session 1 voided at `voidedAt` past ten. */
async function seatWithSession1Voided(args: {
  lateJoinUntilSession: number;
  voidedAt: number;
}) {
  placeNowAt(120);
  const seat = await classSeatHold({
    price: PRICE,
    startsAt: at(0),
    heldFrom: at(-10),
    expiresAt: at(5),
    paymentStartedAt: at(-3),
  });
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: seat.cls.classId },
    select: { classPlanId: true },
  });
  await prisma.classPlan.update({
    where: { id: classPlanId },
    data: { lateJoinUntilSession: args.lateJoinUntilSession },
  });
  const voided = await prisma.appointmentOccurrence.update({
    where: { id: seat.cls.occurrenceIds[0] },
    data: {
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: at(args.voidedAt),
      voidedAt: at(args.voidedAt),
    },
  });
  // Its make-up, ahead of session 2.
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: voided.appointmentId,
      expertProfileId: voided.expertProfileId,
      ordinal: 1,
      startsAt: at(3 * 24 * 60),
      endsAt: at(3 * 24 * 60 + 60),
      isTentative: false,
      completionStatus: "SCHEDULED",
    },
  });
  return atTheDoors(seat, seatedOn, at(120));
}

const settled = async (
  seat: Awaited<ReturnType<typeof seatWithSession1Voided>>,
) => {
  await sweepNow(seat.order.id);
  return seatOutcome(seat);
};

it("session 1 voided after the 10:06 capture had started by then: its ₹4,000 goes back and the seat is kept", async () => {
  const seat = await seatWithSession1Voided({
    lateJoinUntilSession: 2,
    voidedAt: 90,
  });
  await deliverSigned(seat.event(at(6)));
  expect(await settled(seat)).toEqual({
    seats: ["CONFIRMED"],
    refundedPaise: PRICE / 2,
  });

  clockAt(180);
  await reconcileEveryStaleOrder();
  expect((await settled(seat)).refundedPaise).toBe(PRICE / 2);
});

it("session 1 voided before the capture keeps its make-up, and nothing goes back", async () => {
  const seat = await seatWithSession1Voided({
    lateJoinUntilSession: 2,
    voidedAt: 4,
  });
  await deliverSigned(seat.event(at(6)));
  expect(await settled(seat)).toEqual({
    seats: ["CONFIRMED"],
    refundedPaise: 0,
  });
});

it("a class closed to joining when session 1 started stays closed at the capture, whatever became of session 1: the whole price goes back", async () => {
  const seat = await seatWithSession1Voided({
    lateJoinUntilSession: 1,
    voidedAt: 90,
  });
  await deliverSigned(seat.event(at(6)));
  expect(await settled(seat)).toEqual({
    seats: ["CANCELLED"],
    refundedPaise: PRICE,
  });
});
