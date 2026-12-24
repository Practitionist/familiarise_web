/**
 * Leaving a class refunds each remaining session at its own notice tier, before
 * and after the first session alike: in full at 24 hours or more, half from 2
 * to 24 hours, nothing under 2 hours. An ₹8,000 class of 8 sessions (₹1,000
 * each) whose plan sets a 168-hour window and whose booking carries a 72-hour
 * ladder: neither prices a class leave. Real participant DELETE, real Postgres.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import "./harness-seat-leave-route.vt";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay } from "./harness-class-series.vt";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  atClock,
  DAY_MS,
  leaveSeat,
  seatPaidWith,
  startOf,
  type SeatRef,
} from "./harness-seat-leave-route.vt";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);

import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";

refundOnRowsEachTest();
afterEach(() => vi.useRealTimers());

/** An expert ladder that would refund a quarter inside 72 hours, if a class leave read it. */
async function expertLadderOn(appointmentId: string) {
  const ladder = await prisma.cancellationPolicy.create({
    data: {
      version: 900 + Math.floor(Math.random() * 1_000_000),
      status: "ARCHIVED",
      tiers: {
        create: [
          { hoursBefore: 72, refundBps: 10_000 },
          { hoursBefore: 0, refundBps: 2_500 },
        ],
      },
    },
  });
  await prisma.appointment.update({
    where: { id: appointmentId },
    data: { cancellationPolicyId: ladder.id },
  });
}

/**
 * An 8-session ₹8,000 class with `delivered` sessions held, and a card seat on
 * it: the whole class, or with `lateFrom` the sessions from that one on,
 * bought after the session before it ended.
 */
async function seatOnClass(delivered: number, lateFrom?: number) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 800_000,
    sessions: 8,
    delivered,
  });
  await prisma.classPlan.updateMany({
    where: { classes: { some: { id: cls.classId } } },
    data: { refundWindowHours: 168 },
  });
  await expertLadderOn(cls.appointmentId);
  const sessions = lateFrom ? 9 - lateFrom : 8;
  const paid = await seatPaidWith(cls.appointmentId, {
    amount: sessions * 100_000,
    originalAmount: sessions * 100_000,
    paymentIntent: `order_dbtier_ladder_${cls.appointmentId}`,
    sessionsPurchased: sessions,
  });
  await prisma.appointmentParticipant.update({
    where: { id: paid.participantId },
    data: {
      refundWindowHours: 168,
      ...(lateFrom
        ? { holdStartedAt: new Date(Date.now() - (11 - lateFrom) * DAY_MS) }
        : {}),
    },
  });
  const seat: SeatRef = {
    kind: "class",
    eventId: cls.classId,
    userId: paid.userId,
  };
  const next = await startOf(
    cls.occurrenceIds[lateFrom ? lateFrom - 1 : delivered],
  );
  return { seat, paymentId: paid.paymentId, next };
}

it.each([
  ["5 hours before session 1", 0, 5, 750_000],
  ["30 hours before session 1", 0, 30, 800_000],
  ["1 hour before session 1", 0, 1, 700_000],
  ["after 2 sessions, the next one 5 hours away", 2, 5, 550_000],
  [
    "after 2 sessions, every remaining one 24 hours or more away",
    2,
    30,
    600_000,
  ],
])(
  "%s refunds what the ladder prices",
  async (_case, delivered, hoursBefore, refund) => {
    const { seat, paymentId, next } = await seatOnClass(delivered);
    atClock(next.getTime() - hoursBefore * HOUR_MS);

    const shown = await shownSeatTerms(seat);
    expect(shown.expectedRefundPaise).toBe(refund);
    expect((await leaveSeat(seat, shown)).status).toBe(200);

    expect(await refundedPaise(paymentId)).toBe(refund);
  },
);

it("a late joiner who paid ₹6,000 for sessions 3 to 8 and leaves with notice before session 3 is refunded ₹6,000", async () => {
  const { seat, paymentId, next } = await seatOnClass(2, 3);
  atClock(next.getTime() - 30 * HOUR_MS);

  const shown = await shownSeatTerms(seat);
  expect((await leaveSeat(seat, shown)).status).toBe(200);

  expect(await refundedPaise(paymentId)).toBe(600_000);
});

describe("a ₹1,000 class of three sessions, a price three does not divide", () => {
  /** The class, nothing held, and a card seat for all three sessions. */
  async function threeSessionSeat() {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, {
      price: 100_000,
      sessions: 3,
      delivered: 0,
    });
    const paid = await seatPaidWith(cls.appointmentId, {
      amount: 100_000,
      originalAmount: 100_000,
      paymentIntent: `order_dbtier_third_${cls.appointmentId}`,
      sessionsPurchased: 3,
    });
    const seat: SeatRef = {
      kind: "class",
      eventId: cls.classId,
      userId: paid.userId,
    };
    return { cls, seat, paymentId: paid.paymentId };
  }

  it("a leave with every session 24 hours or more away returns the whole ₹1,000, not ₹999.99", async () => {
    const { cls, seat, paymentId } = await threeSessionSeat();
    atClock((await startOf(cls.occurrenceIds[0])).getTime() - 30 * HOUR_MS);

    const shown = await shownSeatTerms(seat);
    expect(shown.expectedRefundPaise).toBe(100_000);
    expect((await leaveSeat(seat, shown)).status).toBe(200);

    expect(await refundedPaise(paymentId)).toBe(100_000);
  });

  it("session 2 refunded its ₹333.33 when its make-up lapsed, then a leave with notice: ₹1,000 in all, paid once", async () => {
    const { cls, seat, paymentId } = await threeSessionSeat();
    const session2 = cls.occurrenceIds[1];
    // Hand-set: the host cancelled session 2 fifteen days back, so its make-up window has lapsed.
    await prisma.appointmentOccurrence.update({
      where: { id: session2 },
      data: {
        completionStatus: "CANCELLED",
        hostCancelledAt: new Date(Date.now() - 15 * DAY_MS),
      },
    });
    expect((await settleCancelledSessionForOne(session2)).stamped).toBe(1);
    expect(await refundedPaise(paymentId)).toBe(33_333);
    atClock((await startOf(cls.occurrenceIds[0])).getTime() - 30 * HOUR_MS);

    const shown = await shownSeatTerms(seat);
    expect((await leaveSeat(seat, shown)).status).toBe(200);

    expect(await refundedPaise(paymentId)).toBe(100_000);
  });
});
