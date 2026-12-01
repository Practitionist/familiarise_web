/**
 * Session credits returned to a credit-funded class seat in stages, on real
 * Postgres: the return that gives back the last consumed credit counts as a
 * whole restoration, so the seat and its recording access end exactly as a
 * single return of every session ends them; an earlier stage keeps both.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost } from "./harness";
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

/** A `free_` payment of `credit` paise of referral credit bought twenty days ago, with its usage row; `expired` lets the credit lapse yesterday. */
async function creditPayment(
  userId: string,
  appointmentId: string,
  credit: number,
  expired = false,
) {
  const boughtAt = new Date(Date.now() - 20 * DAY_MS);
  const payment = await prisma.payment.create({
    data: {
      amount: BigInt(0),
      originalAmount: BigInt(credit),
      paymentMethod: "credits",
      paymentIntent: `free_${Date.now()}_${randomUUID().slice(0, 8)}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      appointmentId,
      isMockPayment: true,
      createdAt: boughtAt,
      legs: {
        create: [{ source: "REFERRAL_CREDIT", amountPaise: BigInt(credit) }],
      },
    },
    select: { id: true },
  });
  const row = await prisma.referralCredit.create({
    data: {
      userId,
      amount: BigInt(credit),
      source: "COMPENSATION",
      usedAmount: BigInt(credit),
      remainingAmount: BigInt(0),
      expiresAt: new Date(Date.now() + (expired ? -1 : 300) * DAY_MS),
      state: "VESTED",
      vestedAt: boughtAt,
    },
    select: { id: true },
  });
  await prisma.referralCreditUsage.create({
    data: {
      creditId: row.id,
      paymentId: payment.id,
      amount: BigInt(credit),
      originalAmount: BigInt(credit),
      createdAt: boughtAt,
    },
    select: { id: true },
  });
  return { paymentId: payment.id, boughtAt };
}

/**
 * A class of `sessions` whose first `delivered` were held and the rest cancelled
 * by the host, and a seat bought with `credit` paise of referral credit (by
 * default four sessions and ₹1,200, none delivered).
 */
async function seedCreditSeat(
  shape: {
    credit?: number;
    sessions?: number;
    delivered?: number;
    expired?: boolean;
  } = {},
) {
  const { credit = CREDIT, sessions = 4, delivered = 0 } = shape;
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: credit,
    sessions,
    delivered,
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: cls.appointmentId, completionStatus: "SCHEDULED" },
    data: {
      completionStatus: "CANCELLED",
      hostCancelledAt: new Date(Date.now() - DAY_MS),
    },
  });
  const buyer = await seedSeatBuyer();
  const { paymentId, boughtAt } = await creditPayment(
    buyer.userId,
    cls.appointmentId,
    credit,
    shape.expired,
  );
  const seat = await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "CONSULTEE",
      status: "CONFIRMED",
      paymentId,
      sessionsPurchased: sessions,
      createdAt: boughtAt,
    },
    select: { id: true },
  });
  return {
    classId: cls.classId,
    appointmentId: cls.appointmentId,
    paymentId,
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

/** Paise of the payment's credit still consumed, and paise its returns restored. */
async function creditOf(paymentId: string) {
  const usage = await prisma.referralCreditUsage.findMany({
    where: { paymentId },
    select: { amount: true, restoredAmount: true },
  });
  return {
    consumed: usage.reduce((sum, u) => sum + Number(u.amount), 0),
    restored: usage.reduce((sum, u) => sum + Number(u.restoredAmount), 0),
  };
}

const revocationIntents = (userId: string) =>
  prisma.streamRevocationRetry.count({ where: { userId } });

describe("₹1,000 of credit over three sessions, which 3 does not divide", () => {
  const ONE_THOUSAND = 100_000;

  it("two returns then the last give back every paisa and end the seat once; a replay of the last changes nothing", async () => {
    const s = await seedCreditSeat({ credit: ONE_THOUSAND, sessions: 3 });

    await returnSessions(s, 2, `ops:${randomUUID()}`);
    expect(await accessOf(s)).toEqual(kept);
    const lastKey = `ops:${randomUUID()}`;
    const last = await returnSessions(s, 1, lastKey);
    const replay = await returnSessions(s, 1, lastKey);

    expect(last.restoredPaise).toBe(33_334);
    expect(replay.refundId).toBe(last.refundId);
    expect(await creditOf(s.paymentId)).toEqual({
      consumed: 0,
      restored: ONE_THOUSAND,
    });
    expect(await accessOf(s)).toEqual(ended);
    expect(await revocationIntents(s.userId)).toBe(1);
    expect(mockRevokeSeat).toHaveBeenCalledTimes(1);
  });

  it("one return of all three gives back every paisa and ends the seat", async () => {
    const s = await seedCreditSeat({ credit: ONE_THOUSAND, sessions: 3 });

    const all = await returnSessions(s, 3, `ops:${randomUUID()}`);

    expect(all.restoredPaise).toBe(ONE_THOUSAND);
    expect(await creditOf(s.paymentId)).toEqual({
      consumed: 0,
      restored: ONE_THOUSAND,
    });
    expect(await accessOf(s)).toEqual(ended);
  });

  it("with one session delivered, the two missed come back at the unit and the delivered one's credit stays spent", async () => {
    const s = await seedCreditSeat({
      credit: ONE_THOUSAND,
      sessions: 3,
      delivered: 1,
    });

    const back = await returnSessions(s, 2, `ops:${randomUUID()}`);

    expect(back.restoredPaise).toBe(66_666);
    expect(await creditOf(s.paymentId)).toEqual({
      consumed: 33_334,
      restored: 66_666,
    });
    expect(await accessOf(s)).toEqual(kept);
    expect(mockRevokeSeat).not.toHaveBeenCalled();
  });
});

it("a cancelled credit-funded plan of three sessions gets every paisa back over two returns", async () => {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const plan = await prisma.subscriptionPlan.create({
    data: {
      title: "Database tier plan",
      price: BigInt(100_000),
      totalSessions: 3,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      consultantProfileId: host.consultantProfileId,
    },
    select: { id: true },
  });
  const subscription = await prisma.subscription.create({
    data: {
      subscriptionPlanId: plan.id,
      requestedById: buyer.consulteeProfileId,
      status: "CANCELLED",
      bookingSource: "DIRECT_CHECKOUT",
      sessionsTotal: 3,
      schedulingPeriodStartsAt: new Date(Date.now() - 25 * DAY_MS),
      schedulingPeriodEndsAt: new Date(Date.now() - 18 * DAY_MS),
      schedulingTimezone: "UTC",
    },
    select: { id: true },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "SUBSCRIPTION", subscriptionId: subscription.id },
    select: { id: true },
  });
  const { paymentId } = await creditPayment(
    buyer.userId,
    appointment.id,
    100_000,
  );

  await restoreSessionCredits({
    paymentId,
    sessions: 2,
    reason: "plan cancelled",
    initiatedByUserId: null,
    dedupeKey: `ops:${randomUUID()}`,
  });
  const last = await restoreSessionCredits({
    paymentId,
    sessions: 1,
    reason: "plan cancelled",
    initiatedByUserId: null,
    dedupeKey: `ops:${randomUUID()}`,
  });

  expect(last.restoredPaise).toBe(33_334);
  expect(await creditOf(paymentId)).toEqual({
    consumed: 0,
    restored: 100_000,
  });
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      amount: true,
      paymentIntent: true,
      refunds: { select: { amountPaise: true, status: true, metadata: true } },
    },
  });
  expect(isFullyRefundedPurchase([payment])).toBe(true);
});

it("staff returning a credit that expired restore it, so the last return still ends the seat", async () => {
  const s = await seedCreditSeat({ expired: true });

  await returnSessions(s, 2, `ops:${randomUUID()}`);
  expect(await accessOf(s)).toEqual(kept);
  await returnSessions(s, 2, `ops:${randomUUID()}`);

  expect((await creditOf(s.paymentId)).consumed).toBe(0);
  expect(await accessOf(s)).toEqual(ended);
});
