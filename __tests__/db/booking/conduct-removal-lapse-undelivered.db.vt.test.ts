/**
 * A conduct removal that lapses undecided refunds only what the seat was not
 * delivered, on real Postgres, measured at the removal: a session that had
 * ended by then keeps its pay, and a session under way or later is refunded.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost, type SeededHost } from "./harness";
import { seedSeatBuyer, seedWebinar } from "./harness-seats";
import { refundOnRows, refundedPaise } from "./harness-refunds.vt";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/stream-client")>(
    "../../../lib/stream-client",
  )),
  isStreamConfigured: () => false,
}));
vi.mock("../../../lib/stream/event-channel-service", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/stream/event-channel-service")
  >("../../../lib/stream/event-channel-service")),
  removeUsersFromEventChannel: vi.fn(async function () {
    return { failedUserIds: [] };
  }),
}));

import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { sweepConductRemovalDeadlines } from "../../../lib/support/conduct-removal-case";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { stampRefundOwed } from "../../../lib/payments/operations/refund-owed";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";
import { readOwedAlreadyHeld } from "../../../lib/backoffice/needs-human";
import { handleDisputeUpdated } from "../../../app/api/webhooks/utils";

const refundDoor = refundBookingPayment as Mock;
const DAY_MS = 24 * HOUR_MS;
/** 8 sessions for ₹8,000 a seat: ₹1,000 a session. */
const SESSIONS = 8;
const SEAT = 800_000;
const UNIT = SEAT / SESSIONS;

beforeEach(() => {
  vi.clearAllMocks();
  refundDoor.mockReset();
  refundDoor.mockImplementation(refundOnRows);
});

/**
 * A class of 8 hour-long sessions, one a day so no two of the host's confirmed
 * sessions overlap: `delivered` held on past days, then (optionally) one under
 * way right now, the rest from two days out.
 */
async function seedClass(shape: { delivered: number; underWay?: boolean }) {
  const host = await seedHost();
  const now = Date.now();
  const plan = await prisma.classPlan.create({
    data: {
      title: `Database tier class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(SEAT),
      totalSessions: SESSIONS,
      expertProfileId: host.expertProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: { classPlanId: plan.id, status: "SCHEDULED" },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: cls.id },
  });
  const startsAt: Date[] = [];
  for (let i = 0; i < SESSIONS; i += 1) {
    const held = i < shape.delivered;
    const live = shape.underWay && i === shape.delivered;
    const start = held
      ? new Date(now - (shape.delivered - i + 6) * DAY_MS)
      : live
        ? new Date(now - HOUR_MS / 2)
        : new Date(now + (i - shape.delivered + 2) * DAY_MS);
    startsAt.push(start);
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: appointment.id,
        ordinal: i + 1,
        startsAt: start,
        endsAt: new Date(start.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: held ? "COMPLETED" : "SCHEDULED",
      },
    });
  }
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: appointment.id,
      userId: host.userId,
      role: "EXPERT",
      status: "CONFIRMED",
    },
  });
  return { host, appointmentId: appointment.id, startsAt };
}

/** A confirmed, card-paid seat bought at `boughtAt` for `sessions` of the event. */
async function seatOn(
  event: { host: SeededHost; appointmentId: string },
  seat: { paise: number; sessions: number | null; boughtAt: Date },
) {
  const buyer = await seedSeatBuyer();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(seat.paise),
      originalAmountPaise: BigInt(seat.paise),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: event.appointmentId,
      isMockPayment: true,
      expiresAt: null,
      createdAt: seat.boughtAt,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(seat.paise) }] },
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: event.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      sessionsPurchased: seat.sessions,
      // A late seat was sold the last of the class's sessions.
      sessionsSold: Array.from(
        { length: seat.sessions ?? 0 },
        (_, i) => SESSIONS - (seat.sessions ?? 0) + i + 1,
      ),
      createdAt: seat.boughtAt,
    },
  });
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: event.host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(seat.paise),
      platformFeePaise: BigInt(seat.paise / 5),
      expertSharePaise: BigInt(seat.paise - seat.paise / 5),
      status: "PENDING",
      holdUntilAt: null,
    },
  });
  return { userId: buyer.userId, paymentId: payment.id };
}

/** The host removes the learner now; support does not decide, and the sweep runs 73 hours on. */
async function removeAndLapse(
  event: { host: SeededHost; appointmentId: string },
  userId: string,
  beforeLapse?: () => Promise<void>,
) {
  const removed = await removeAttendeeForConduct({
    appointmentId: event.appointmentId,
    targetUserId: userId,
    actorUserId: event.host.userId,
    reason: "HARASSMENT",
    authorizeTx: async () => true,
    note: "Abusive messages in chat",
  });
  await beforeLapse?.();
  const errors: string[] = [];
  await sweepConductRemovalDeadlines({
    limit: 50,
    now: new Date(Date.now() + 73 * HOUR_MS),
    errors,
  });
  expect(errors).toEqual([]);
  return removed!.caseId;
}

const longAgo = () => new Date(Date.now() - 30 * DAY_MS);

describe("a lapsed conduct removal on a class seat", () => {
  it("removed after session 3 of 8: ₹5,000 back under the case's key, the three taught sessions kept", async () => {
    const cls = await seedClass({ delivered: 3 });
    const seat = await seatOn(cls, {
      paise: SEAT,
      sessions: SESSIONS,
      boughtAt: longAgo(),
    });

    const caseId = await removeAndLapse(cls, seat.userId);

    const refunds = await prisma.refund.findMany({
      where: { paymentId: seat.paymentId },
      select: { amountPaise: true, dedupeKey: true },
    });
    expect(refunds).toMatchObject([
      {
        amountPaise: 5 * UNIT,
        dedupeKey: `conduct-removal:${caseId}:pay:${seat.paymentId}`,
      },
    ]);
  });

  it("removed while session 4 is under way: that session is refunded with the rest, ₹5,000", async () => {
    const cls = await seedClass({ delivered: 3, underWay: true });
    const seat = await seatOn(cls, {
      paise: SEAT,
      sessions: SESSIONS,
      boughtAt: longAgo(),
    });

    await removeAndLapse(cls, seat.userId);

    expect(await refundedPaise(seat.paymentId)).toBe(5 * UNIT);
  });

  it("removed before any session: the whole ₹8,000", async () => {
    const cls = await seedClass({ delivered: 0 });
    const seat = await seatOn(cls, {
      paise: SEAT,
      sessions: SESSIONS,
      boughtAt: longAgo(),
    });

    await removeAndLapse(cls, seat.userId);

    expect(await refundedPaise(seat.paymentId)).toBe(SEAT);
  });

  it("a voided session's ₹1,000 owed and waiting at the removal: ₹1,000 under the session's key and at most ₹5,000 for the case, ₹6,000 in all", async () => {
    const cls = await seedClass({ delivered: 2 });
    const seat = await seatOn(cls, {
      paise: SEAT,
      sessions: SESSIONS,
      boughtAt: longAgo(),
    });
    // The third session ran five days ago and was voided by an outage; its unit is owed.
    const voided = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: cls.appointmentId, ordinal: 3 },
      select: { id: true },
    });
    const startsAt = new Date(Date.now() - 5 * DAY_MS);
    const voidedAt = new Date(startsAt.getTime() + DAY_MS);
    await prisma.appointmentOccurrence.update({
      where: { id: voided.id },
      data: {
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        completionStatus: "VOIDED",
        outcome: "PLATFORM_OUTAGE",
        outcomeAt: voidedAt,
        voidedAt,
      },
    });
    // A refund that could not be driven yet leaves the unit owed under the session's key.
    const sessionKey = occurrenceRefundKey(voided.id, seat.paymentId);
    await prisma.$transaction((tx) =>
      stampRefundOwed(tx, {
        paymentId: seat.paymentId,
        amountPaise: UNIT,
        key: sessionKey,
        reason: "session voided by a platform outage",
      }),
    );
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { id: seat.paymentId },
        select: { refundOwedKey: true, refundOwedPaise: true },
      }),
    ).toMatchObject({ refundOwedKey: sessionKey, refundOwedPaise: UNIT });

    await removeAndLapse(cls, seat.userId);
    for (let i = 0; i < 2; i += 1) {
      await prisma.payment.updateMany({
        where: { id: seat.paymentId, refundOwedKey: { not: null } },
        data: { refundOwedAt: new Date(Date.now() - DAY_MS) },
      });
      await retryAutoRefunds({ limit: 50 });
      await sweepConductRemovalDeadlines({
        limit: 50,
        now: new Date(Date.now() + 73 * HOUR_MS),
        errors: [],
      });
    }

    const refunds = await prisma.refund.findMany({
      where: { paymentId: seat.paymentId },
      select: { amountPaise: true, dedupeKey: true },
    });
    expect(refunds).toMatchObject([
      { amountPaise: UNIT, dedupeKey: sessionKey },
    ]);
    // The case's share is the six undelivered sessions less the one its own key returns.
    const offered = (await readOwedAlreadyHeld())
      .filter((row) => row.paymentId === seat.paymentId)
      .map((row) => row.amountPaise);
    expect(offered).toEqual([5 * UNIT]);
  });

  it("a dispute lost with ₹3,000 taken after the removal and before the lapse: the case refunds the ₹3,000 left of the ₹6,000 undelivered", async () => {
    const cls = await seedClass({ delivered: 2 });
    const seat = await seatOn(cls, {
      paise: SEAT,
      sessions: SESSIONS,
      boughtAt: longAgo(),
    });

    await removeAndLapse(cls, seat.userId, async () => {
      const dispute = await prisma.dispute.create({
        data: {
          paymentId: seat.paymentId,
          amountPaise: BigInt(SEAT),
          reason: "fraud",
          status: "NEEDS_RESPONSE",
          disputeId: `disp_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
        },
      });
      await handleDisputeUpdated(
        dispute.disputeId,
        "lost",
        null,
        null,
        3 * UNIT,
      );
    });
    await prisma.payment.updateMany({
      where: { id: seat.paymentId, refundOwedKey: { not: null } },
      data: { refundOwedAt: new Date(Date.now() - DAY_MS) },
    });
    await retryAutoRefunds({ limit: 50 });

    // Six undelivered sessions, less what the bank already returned.
    expect(await refundedPaise(seat.paymentId)).toBe(3 * UNIT);
  });

  it("a late joiner who bought sessions 3 to 8 for ₹6,000, removed after session 4: ₹4,000", async () => {
    const cls = await seedClass({ delivered: 4 });
    // Bought after session 2 ended and before session 3 began.
    const boughtAt = new Date(cls.startsAt[1].getTime() + 2 * HOUR_MS);
    const seat = await seatOn(cls, { paise: 6 * UNIT, sessions: 6, boughtAt });

    await removeAndLapse(cls, seat.userId);

    expect(await refundedPaise(seat.paymentId)).toBe(4 * UNIT);
  });
});

describe("a lapsed conduct removal on a webinar seat", () => {
  const WEBINAR_SEAT = 100_000;
  const webinarSeat = async (startsAt: Date) => {
    const webinar = await seedWebinar({
      capacity: 10,
      price: WEBINAR_SEAT,
      startsAt,
    });
    const seat = await seatOn(webinar, {
      paise: WEBINAR_SEAT,
      sessions: null,
      boughtAt: longAgo(),
    });
    return { webinar, seat };
  };

  it("removed mid-webinar: refunded in full", async () => {
    const { webinar, seat } = await webinarSeat(
      new Date(Date.now() - HOUR_MS / 2),
    );

    await removeAndLapse(webinar, seat.userId);

    expect(await refundedPaise(seat.paymentId)).toBe(WEBINAR_SEAT);
  });

  it("removed after the webinar ended: nothing is refunded and no refund is left owed", async () => {
    const { webinar, seat } = await webinarSeat(
      new Date(Date.now() - 3 * HOUR_MS),
    );

    await removeAndLapse(webinar, seat.userId);

    expect(await refundedPaise(seat.paymentId)).toBe(0);
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: seat.paymentId },
      select: { refundOwedKey: true },
    });
    expect(payment.refundOwedKey).toBeNull();
  });
});
