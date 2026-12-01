/**
 * Session credits returned to a credit-funded class seat in stages, on real
 * Postgres: the return that gives back the last consumed credit counts as a
 * whole restoration, so the seat and its recording access end exactly as a
 * single return of every session ends them; an earlier stage keeps both.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay, seatClassBuyer } from "./harness-class-series";
import { seedSeatBuyer } from "./harness-seats";

jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
const mockRevokeSeat = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock("../../../lib/stream/access-revocation", () => ({
  ...jest.requireActual("../../../lib/stream/access-revocation"),
  revokeRefundedSeatAccess: (...a: unknown[]) => mockRevokeSeat(...a),
}));

import { getEventAttendeeIds } from "../../../lib/stream/recording-utils";
import { isFullyRefundedPurchase } from "../../../lib/payments/utils/refund-balance";

// The database tier stubs the refund doors; this suite drives the real one.
const { restoreSessionCredits } = jest.requireActual(
  "../../../lib/payments/operations/booking-refund",
) as typeof import("../../../lib/payments/operations/booking-refund");

const DAY_MS = 24 * HOUR_MS;
const CREDIT = 120_000;

/** A four-session class whose host cancelled every session, and a seat bought twenty days ago with ₹1,200 of referral credit. */
async function seedCreditSeat() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: CREDIT,
    sessions: 4,
    delivered: 0,
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: cls.appointmentId },
    data: {
      completionStatus: "CANCELLED",
      hostCancelledAt: new Date(Date.now() - DAY_MS),
    },
  });
  const buyer = await seedSeatBuyer();
  const boughtAt = new Date(Date.now() - 20 * DAY_MS);
  const payment = await prisma.payment.create({
    data: {
      amount: BigInt(0),
      originalAmount: BigInt(CREDIT),
      paymentMethod: "credits",
      paymentIntent: `free_${Date.now()}_${randomUUID().slice(0, 8)}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: cls.appointmentId,
      isMockPayment: true,
      createdAt: boughtAt,
      legs: {
        create: [{ source: "REFERRAL_CREDIT", amountPaise: BigInt(CREDIT) }],
      },
    },
    select: { id: true },
  });
  const credit = await prisma.referralCredit.create({
    data: {
      userId: buyer.userId,
      amount: BigInt(CREDIT),
      source: "COMPENSATION",
      usedAmount: BigInt(CREDIT),
      remainingAmount: BigInt(0),
      expiresAt: new Date(Date.now() + 300 * DAY_MS),
      state: "VESTED",
      vestedAt: boughtAt,
    },
    select: { id: true },
  });
  await prisma.referralCreditUsage.create({
    data: {
      creditId: credit.id,
      paymentId: payment.id,
      amount: BigInt(CREDIT),
      originalAmount: BigInt(CREDIT),
      createdAt: boughtAt,
    },
    select: { id: true },
  });
  const seat = await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "CONSULTEE",
      status: "CONFIRMED",
      paymentId: payment.id,
      sessionsPurchased: 4,
      createdAt: boughtAt,
    },
    select: { id: true },
  });
  return {
    classId: cls.classId,
    appointmentId: cls.appointmentId,
    paymentId: payment.id,
    userId: buyer.userId,
    seatId: seat.id,
  };
}

type Seeded = Awaited<ReturnType<typeof seedCreditSeat>>;

const returnSessions = (s: Seeded, sessions: number, dedupeKey: string) =>
  restoreSessionCredits({
    paymentId: s.paymentId,
    sessions,
    reason: "host cancelled sessions",
    initiatedByUserId: null,
    dedupeKey,
  });

/** What the recording and calendar readers see of the seat: its status, the refunds as they select them, and the attendee roster. */
async function accessOf(s: Seeded) {
  const seat = await prisma.appointmentParticipant.findUniqueOrThrow({
    where: { id: s.seatId },
    select: { status: true },
  });
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: s.paymentId },
    select: {
      amount: true,
      paymentIntent: true,
      refunds: { select: { amountPaise: true, status: true, metadata: true } },
    },
  });
  const attendees = await getEventAttendeeIds({
    id: s.appointmentId,
    class: { id: s.classId },
  });
  return {
    seat: seat.status,
    refundedOut: isFullyRefundedPurchase([payment]),
    plays: attendees.includes(s.userId),
  };
}

const kept = { seat: "CONFIRMED", refundedOut: false, plays: true };
const ended = { seat: "REFUNDED", refundedOut: true, plays: false };

beforeEach(() => mockRevokeSeat.mockClear());

it("two sessions of four keep the seat; the next two, the last credit, end it as a whole restoration, once", async () => {
  const s = await seedCreditSeat();

  const first = await returnSessions(s, 2, `ops:${randomUUID()}`);
  expect(first.restoredPaise).toBe(CREDIT / 2);
  expect(await accessOf(s)).toEqual(kept);
  expect(mockRevokeSeat).not.toHaveBeenCalled();

  const lastKey = `ops:${randomUUID()}`;
  const last = await returnSessions(s, 2, lastKey);
  expect(last.restoredPaise).toBe(CREDIT / 2);
  expect(await accessOf(s)).toEqual(ended);
  expect(mockRevokeSeat).toHaveBeenCalledTimes(1);

  // A replay of the last stage answers the same refund and changes nothing.
  const replay = await returnSessions(s, 2, lastKey);
  expect(replay.refundId).toBe(last.refundId);
  expect(await accessOf(s)).toEqual(ended);
  expect(mockRevokeSeat).toHaveBeenCalledTimes(1);
  expect(await prisma.refund.count({ where: { paymentId: s.paymentId } })).toBe(
    2,
  );
});

it("all four sessions in one return end the seat the same way", async () => {
  const s = await seedCreditSeat();

  await returnSessions(s, 4, `ops:${randomUUID()}`);

  expect(await accessOf(s)).toEqual(ended);
  expect(mockRevokeSeat).toHaveBeenCalledTimes(1);
});

it("a seat paid by card is refused, with nothing written", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: CREDIT,
    sessions: 4,
    delivered: 0,
  });
  const { paymentId } = await seatClassBuyer(cls, {
    price: CREDIT,
    sessions: 4,
  });

  await expect(
    restoreSessionCredits({
      paymentId,
      sessions: 2,
      reason: "host cancelled sessions",
      initiatedByUserId: null,
      dedupeKey: `ops:${randomUUID()}`,
    }),
  ).rejects.toMatchObject({ code: "NOT_CREDIT_FUNDED" });
  expect(await prisma.refund.count({ where: { paymentId } })).toBe(0);
});
