/**
 * A learner's leave is decided at the instant it is priced, which is read
 * after every lock the leave waits on is held, not at the route's earlier read.
 * Through the real participant DELETE on real Postgres, with the clock moved
 * across a session start while the leave waits, on the event's appointment
 * lock or on a seat or payment row another connection holds:
 *  - a webinar that started during the wait refuses the leave, with the seat,
 *    the money and the marker untouched;
 *  - a class whose last session started during the wait refuses the same way;
 *  - a class exit, or a class leave, whose price changed during the wait no
 *    longer matches the quote the learner confirmed, and is refused.
 */
import { afterEach, expect, it, vi } from "vitest";
import "./harness-seat-leave-route.vt";
import prisma from "../../../lib/prisma";
import { readRefundQuoteChanged } from "../../../lib/appointments/cancel-requote";
import { HOUR_MS, seedHost } from "./harness";
import {
  CLASS_UNDER_WAY,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series.vt";
import { refundOnRowsEachTest } from "./harness-refunds.vt";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  atClock,
  DAY_MS,
  leaveSeat,
  NOTHING_WRITTEN,
  releaseWrites,
  startOf,
  waitOnAppointmentLockAcross,
  waitOnRowAcross,
  type SeatRef,
} from "./harness-seat-leave-route.vt";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

refundOnRowsEachTest();
afterEach(() => vi.useRealTimers());

/** A paid ₹500 webinar seat starting in a day, refunded in full up to its start (the host moved it after the purchase). */
async function webinarSeatRefundedToTheStart() {
  const startsAt = new Date(Date.now() + DAY_MS);
  const webinar = await seedWebinar({ capacity: 1, startsAt });
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: webinar.appointmentId },
    data: { movedAt: new Date() },
  });
  const participant = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
    select: { id: true },
  });
  const seat: SeatRef = {
    kind: "webinar",
    eventId: webinar.webinarId,
    userId: buyer.userId,
  };
  return { webinar, seat, paymentId: payment.id, participant, startsAt };
}

const STARTED = {
  status: 409,
  body: {
    error: "Cannot leave an event that has already started.",
    code: "EVENT_STARTED",
    errorType: "EVENT_STARTED",
  },
};

it("a webinar that starts while the leave waits on the lock refuses the full refund it showed", async () => {
  const { webinar, seat, paymentId, startsAt } =
    await webinarSeatRefundedToTheStart();
  atClock(startsAt.getTime() - 30_000);
  const shown = await shownSeatTerms(seat);
  expect(shown).toEqual({
    expectedRefundPaise: 50_000,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: false,
  });

  const answer = await waitOnAppointmentLockAcross(
    webinar.appointmentId,
    new Date(startsAt.getTime() + 30_000),
    () => leaveSeat(seat, shown),
  );

  expect(answer).toEqual(STARTED);
  expect(
    await releaseWrites(webinar.appointmentId, seat.userId, paymentId),
  ).toEqual(NOTHING_WRITTEN);
});

it("a class whose last session starts while the leave waits refuses the leave", async () => {
  const host = await seedHost();
  const shape = { price: 200_000, sessions: 2, delivered: 1 };
  const cls = await seedClassUnderWay(host, shape);
  const buyer = await seatClassBuyer(cls, shape);
  const startsAt = new Date(Date.now() + DAY_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: cls.occurrenceIds[1] },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  const seat: SeatRef = {
    kind: "class",
    eventId: cls.classId,
    userId: buyer.userId,
  };
  atClock(startsAt.getTime() - 30_000);
  const shown = await shownSeatTerms(seat);
  // Inside two hours the last session's tier refunds nothing, so the click confirms ₹0.
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: false,
  });

  const answer = await waitOnAppointmentLockAcross(
    cls.appointmentId,
    new Date(startsAt.getTime() + 30_000),
    () => leaveSeat(seat, shown),
  );

  expect(answer).toEqual({
    status: 409,
    body: {
      error: "Cannot leave a class after its last session has started.",
      code: "EVENT_STARTED",
      errorType: "EVENT_STARTED",
    },
  });
  expect(
    await releaseWrites(cls.appointmentId, buyer.userId, buyer.paymentId),
  ).toEqual(NOTHING_WRITTEN);
});

it("a class exit whose next session starts while it waits no longer matches the confirmed quote", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
  const buyer = await seatClassBuyer(cls, CLASS_UNDER_WAY);
  // Three upcoming sessions voided as host-absent in the last three days: the exit right.
  for (const [i, id] of cls.occurrenceIds.slice(3, 6).entries()) {
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        completionStatus: "VOIDED",
        voidedAt: new Date(Date.now() - (i + 1) * DAY_MS),
        outcome: "HOST_ABSENT",
        outcomeConfirmedAt: new Date(),
      },
    });
  }
  const next = await startOf(cls.occurrenceIds[6]);
  const seat: SeatRef = {
    kind: "class",
    eventId: cls.classId,
    userId: buyer.userId,
  };
  atClock(next.getTime() - 30_000);
  const shown = await shownSeatTerms({ ...seat, exit: true });
  expect(shown.expectedRefundPaise).toBe(7_000);

  const answer = await waitOnAppointmentLockAcross(
    cls.appointmentId,
    new Date(next.getTime() + 30_000),
    () => leaveSeat(seat, shown, true),
  );

  expect(answer.status).toBe(409);
  expect(readRefundQuoteChanged(answer.body)).toEqual({
    code: "REFUND_QUOTE_CHANGED",
    refundPaise: 6_000,
    refundPct: 60,
    creditRestoresInFull: false,
  });
  expect(
    await releaseWrites(cls.appointmentId, buyer.userId, buyer.paymentId),
  ).toEqual(NOTHING_WRITTEN);
});

it.each(["AppointmentParticipant", "Payment"] as const)(
  "a webinar that starts while the leave waits on the %s row another connection holds refuses the full refund it showed",
  async (table) => {
    const { webinar, seat, paymentId, participant, startsAt } =
      await webinarSeatRefundedToTheStart();
    atClock(startsAt.getTime() - 30_000);
    const shown = await shownSeatTerms(seat);
    expect(shown.expectedRefundPaise).toBe(50_000);

    const answer = await waitOnRowAcross(
      {
        table,
        id: table === "Payment" ? paymentId : participant.id,
      },
      new Date(startsAt.getTime() + 30_000),
      () => leaveSeat(seat, shown),
    );

    expect(answer).toEqual(STARTED);
    expect(
      await releaseWrites(webinar.appointmentId, seat.userId, paymentId),
    ).toEqual(NOTHING_WRITTEN);
  },
);

it("a class leave whose next session crosses into the 50 % tier while the payment row is held is re-quoted, not paid at the earlier tier", async () => {
  const host = await seedHost();
  const shape = { price: 800_000, sessions: 8, delivered: 1 };
  const cls = await seedClassUnderWay(host, shape);
  const buyer = await seatClassBuyer(cls, shape);
  const seat: SeatRef = {
    kind: "class",
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const next = await startOf(cls.occurrenceIds[1]);
  // Thirty seconds outside the 24 h tier: every remaining session in full.
  atClock(next.getTime() - DAY_MS - 30_000);
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(700_000);

  const answer = await waitOnRowAcross(
    { table: "Payment", id: buyer.paymentId },
    new Date(next.getTime() - DAY_MS + 30_000),
    () => leaveSeat(seat, shown),
  );

  expect(answer.status).toBe(409);
  expect(readRefundQuoteChanged(answer.body)).toEqual({
    code: "REFUND_QUOTE_CHANGED",
    refundPaise: 650_000,
    refundPct: 81.25,
    creditRestoresInFull: false,
  });
  expect(
    await releaseWrites(cls.appointmentId, seat.userId, buyer.paymentId),
  ).toEqual(NOTHING_WRITTEN);
});
