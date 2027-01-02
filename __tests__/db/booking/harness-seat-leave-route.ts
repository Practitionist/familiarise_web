/**
 * Import first in a database-tier suite that drives the participant DELETE (a
 * learner's leave or exit, an organiser's removal): it registers the route's
 * edges (the signed-in user, the rate limiter, Novu, the Stream drive of the
 * seat access intent, which itself is written for real, and the real
 * appointment lock with a hook that says when the door reached it), then gives
 * the actors, the DELETE, what a release writes, and the two waits a leave can
 * meet: the event's appointment lock and a row another connection holds.
 */
import { vi, type Mock } from "vitest";
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).authAsSessionUser(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () => ({
  revokeEndedSeatAccess: vi.fn(async () => undefined),
  revokeRefundedSeatAccess: vi.fn(async () => undefined),
  persistSeatRevocation: vi.fn(async () => undefined),
  persistSeatRevocationInTx: (
    await vi.importActual<
      typeof import("../../../lib/stream/access-revocation")
    >("../../../lib/stream/access-revocation")
  ).persistSeatRevocationInTx,
}));
vi.mock("../../../utils/appointmentlock", async () => {
  const actual = await vi.importActual<
    typeof import("../../../utils/appointmentlock")
  >("../../../utils/appointmentlock");
  const hook = await vi.importActual<
    typeof import("./harness-seat-leave-route-hook")
  >("./harness-seat-leave-route-hook");
  return {
    ...actual,
    withAppointmentLock: (
      ...args: Parameters<typeof actual.withAppointmentLock>
    ) => {
      hook.reachedLock();
      return actual.withAppointmentLock(...args);
    },
  };
});

import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  lockAppointment,
  unlockAppointment,
} from "../../../utils/appointmentlock";
import { DELETE as webinarDelete } from "../../../app/api/participants/webinar/[webinarId]/route";
import { DELETE as classDelete } from "../../../app/api/participants/class/[classId]/route";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import { freezeDateAt } from "../../fixtures/frozen-date";
import { HOUR_MS, untilLockWaiter, type SeededHost } from "./harness";
import { refundedPaise } from "./harness-refunds";
import { spendReferralCredit } from "./harness-seat-leave";
import { untilDoorReachesLock } from "./harness-seat-leave-route-hook";
import { sessionUser } from "./harness-session";
import { seedSeatBuyer } from "./harness-seats";
import { seedUser } from "../seed";

export const DAY_MS = 24 * HOUR_MS;

/** Freezes the clock at `at`; pair with `vi.useRealTimers()` after each test. */
export const atClock = (at: Date | number) =>
  freezeDateAt(new Date(at).toISOString());

export const asLearner = (userId: string) => ({
  id: userId,
  role: "LEARNER",
  expertProfileId: null,
  learnerProfileId: null,
  name: "Learner",
});

export const asHost = (host: SeededHost) => ({
  id: host.userId,
  role: "EXPERT",
  expertProfileId: host.expertProfileId,
  learnerProfileId: null,
  name: "Host",
});

export type SeatRef = {
  kind: "webinar" | "class";
  eventId: string;
  userId: string;
};

/** The participant DELETE as `actor` sends it: `body` as the leave dialog sends it, none as the roster does. */
export async function sendSeatDelete(
  actor: Record<string, unknown>,
  seat: SeatRef,
  body?: unknown,
  exit = false,
) {
  sessionUser.current = actor;
  const query = `userId=${seat.userId}${exit ? "&mode=exit" : ""}`;
  const request = new Request(
    `http://localhost/api/participants/${seat.kind}/${seat.eventId}?${query}`,
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  const response =
    seat.kind === "webinar"
      ? await webinarDelete(request, {
          params: Promise.resolve({ webinarId: seat.eventId }),
        })
      : await classDelete(request, {
          params: Promise.resolve({ classId: seat.eventId }),
        });
  return { status: response.status, body: (await response.json()) as unknown };
}

/** The learner's own leave (or exit) of `seat`. */
export const leaveSeat = (seat: SeatRef, body?: unknown, exit = false) =>
  sendSeatDelete(asLearner(seat.userId), seat, body, exit);

/** Everything a release writes for the seat, read back from the tables. */
export async function releaseWrites(
  appointmentId: string,
  userId: string,
  paymentId: string,
) {
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId, userId, role: "LEARNER" },
    select: { id: true, status: true },
  });
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { refundOwedKey: true },
  });
  return {
    seat: seat.status,
    seatHistory: await prisma.bookingStatusHistory.count({
      where: { entity: "SEAT", entityId: seat.id },
    }),
    refundOwedKey: payment.refundOwedKey,
    accessIntents: await prisma.streamRevocationOutbox.count({
      where: { kind: "SEAT_ACCESS_REVOKE", planId: appointmentId, userId },
    }),
    refunded: await refundedPaise(paymentId),
  };
}

/** {@link releaseWrites} of a seat nothing was released or refunded for. */
export const NOTHING_WRITTEN = {
  seat: "CONFIRMED",
  seatHistory: 0,
  refundOwedKey: null,
  accessIntents: 0,
  refunded: 0,
};

/** The seat's status, and whether an organiser's removal blocks a rejoin. */
export async function seatAfter(appointmentId: string, userId: string) {
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId, userId, role: "LEARNER" },
    select: { status: true, removedByUserId: true },
  });
  return { status: seat.status, blocked: seat.removedByUserId !== null };
}

/** Items a released seat left for a person, of every kind, and the refunds the door was asked for. */
export async function leftForAPerson(paymentId: string) {
  const door =
    (await import("../../../lib/payments/operations/booking-refund")) as unknown as {
      refundBookingPayment: Mock;
    };
  return {
    items: await prisma.systemEvent.count({
      where: {
        correlationId: {
          in: [
            `partial-credit:${paymentId}`,
            `seat-share-unrecorded:${paymentId}`,
          ],
        },
      },
    }),
    refundCalls: door.refundBookingPayment.mock.calls.filter(
      ([args]) => args.paymentId === paymentId,
    ).length,
  };
}

/** Items under one correlation id. */
export const itemsUnder = (correlationId: string) =>
  prisma.systemEvent.count({ where: { correlationId } });

/**
 * Holds the event's appointment lock, sends the door, and once the door is
 * waiting on that lock moves the clock to `after` and lets it through.
 */
export async function waitOnAppointmentLockAcross(
  appointmentId: string,
  after: Date,
  send: () => Promise<{ status: number; body: unknown }>,
) {
  const held = await lockAppointment(appointmentId);
  const reached = untilDoorReachesLock();
  const pending = send();
  await reached;
  // At least one refused acquire: the door is waiting behind the held lock.
  await new Promise((resolve) => setTimeout(resolve, 400));
  vi.setSystemTime(after);
  await unlockAppointment(held);
  return pending;
}

/**
 * Another connection holds the row `FOR UPDATE` while the door runs; once the
 * door waits on it, the clock moves to `after` and the holder commits. With
 * `touch`, the holder also updates the row, so the waiting door's transaction
 * is aborted and retried.
 */
export async function waitOnRowAcross(
  row: { table: "AppointmentParticipant" | "Payment"; id: string },
  after: Date,
  send: () => Promise<{ status: number; body: unknown }>,
  touch = false,
) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const holder = prisma.$transaction(
    async (tx) => {
      await tx.$queryRawUnsafe(
        `SELECT id FROM "${row.table}" WHERE id = $1 FOR UPDATE`,
        row.id,
      );
      locked();
      await released;
      if (touch) {
        await tx.$executeRawUnsafe(
          `UPDATE "${row.table}" SET "updatedAt" = now() WHERE id = $1`,
          row.id,
        );
      }
    },
    { timeout: 25_000, maxWait: 10_000 },
  );
  await isLocked;
  const pending = send();
  await untilLockWaiter();
  vi.setSystemTime(after);
  release();
  await holder;
  return pending;
}

/** A `free_` seat bought twenty days ago with a list price and nothing paid in money, which spent `creditPaise` of referral credit. */
export async function freeIntentSeat(
  appointmentId: string,
  listPaise: number,
  creditPaise: number,
  sessionsPurchased: number | null,
) {
  return seatPaidWith(appointmentId, {
    amount: 0,
    originalAmount: listPaise,
    paymentIntent: `free_${randomUUID()}`,
    creditPaise,
    sessionsPurchased,
  });
}

/** A seat on `appointmentId` bought twenty days ago with the given payment; a credit seat spends `creditPaise`. */
export async function seatPaidWith(
  appointmentId: string,
  payment: {
    amount: number;
    originalAmount: number;
    paymentIntent: string;
    creditPaise?: number;
    sessionsPurchased: number | null;
    /** The class session numbers sold; absent, the last `sessionsPurchased` of the class. */
    sessionsSold?: number[];
  },
) {
  const buyer = await seedSeatBuyer();
  const ordinals = (
    await prisma.appointmentOccurrence.findMany({
      where: { appointmentId, deletedAt: null },
      select: { ordinal: true },
      distinct: ["ordinal"],
      orderBy: { ordinal: "asc" },
    })
  ).map((o) => o.ordinal);
  const count = payment.sessionsPurchased;
  const sessionsSold =
    payment.sessionsSold ?? (count ? ordinals.slice(-count) : []);
  const boughtAt = new Date(Date.now() - 20 * DAY_MS);
  const row = await prisma.payment.create({
    data: {
      amountPaise: BigInt(payment.amount),
      originalAmountPaise: BigInt(payment.originalAmount),
      paymentMethod: payment.amount === 0 ? "NONE" : "CARD",
      paymentIntent: payment.paymentIntent,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId,
      isMockPayment: true,
      createdAt: boughtAt,
      ...(payment.amount > 0
        ? {
            legs: {
              create: [{ source: "CARD", amountPaise: BigInt(payment.amount) }],
            },
          }
        : {}),
    },
  });
  const participant = await prisma.appointmentParticipant.create({
    data: {
      appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: row.id,
      sessionsPurchased: payment.sessionsPurchased,
      sessionsSold,
      createdAt: boughtAt,
    },
    select: { id: true },
  });
  if (payment.creditPaise) {
    await spendReferralCredit(buyer.userId, row.id, payment.creditPaise);
  }
  return {
    userId: buyer.userId,
    paymentId: row.id,
    participantId: participant.id,
  };
}

/** When the session with `occurrenceId` starts. */
export const startOf = async (occurrenceId: string) =>
  (
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: occurrenceId },
      select: { startsAt: true },
    })
  ).startsAt;

/** An operator's hand refund of `paise`, recorded as settling `settledKey`; with `failedKey`, the refund the gateway refused first. */
export async function handRefundRecordedAs(
  paymentId: string,
  settledKey: string,
  paise: number,
  failedKey?: string,
) {
  if (failedKey) {
    await prisma.refund.create({
      data: {
        paymentId,
        amountPaise: BigInt(paise),
        status: "FAILED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: failedKey,
        paymentGateway: "RAZORPAY",
      },
    });
  }
  await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(paise),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      dedupeKey: `ops:hand:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      metadata: {
        settledOwed: {
          key: settledKey,
          reason: "ops",
          owedPaise: null,
          settledPaise: paise,
          stillOwedPaise: 0,
          note: "settled by hand",
        },
      },
    },
  });
}

/** An operator already returned `paise` of the seat's referral credit: the usage drops by it and a ₹0 credit refund row records it. */
export async function creditPartlyReturned(paymentId: string, paise: number) {
  await prisma.referralCreditUsage.updateMany({
    where: { paymentId },
    data: {
      amountPaise: { decrement: BigInt(paise) },
      restoredAmountPaise: BigInt(paise),
    },
  });
  await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(0),
      status: "SUCCEEDED",
      refundId: `credits_${randomUUID()}`,
      dedupeKey: `ops:credit:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      metadata: { source: "free-credit" },
    },
  });
}

/** A learner waiting for a seat on the event; a released seat notifies them. */
export async function seedWaiter(
  appointmentId: string,
  planKind: "WEBINAR" | "CLASS",
) {
  const { userId } = await seedUser("USER", "learner");
  return prisma.appointmentWaitlist.create({
    data: { appointmentId, userId, planKind, planId: randomUUID() },
    select: { id: true },
  });
}

/** A waiter's status, and when they were told a seat opened. */
export const waiterAfter = async (id: string) =>
  prisma.appointmentWaitlist.findUniqueOrThrow({
    where: { id },
    select: { status: true, notifiedAt: true },
  });

/** The "a seat opened" bells staged for the event. */
export const seatOpenedNotices = (appointmentId: string) =>
  prisma.notificationOutbox.count({
    where: {
      entityRef: `appointment:${appointmentId}`,
      workflowId: NOVU_WORKFLOWS.EVENT_SEAT_OPENED,
    },
  });
