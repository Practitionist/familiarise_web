/**
 * An incident that voids a session of a cancelled class pays a released seat
 * only for a session the seat had by its release, the rule its share used, so
 * one session is never paid twice. An ₹8,000 class seat, 8 sessions, 2
 * delivered; the incident voids session 3.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { banLearner, sweepOwed } from "./harness-ban";

jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/stream-client", () => ({
  ...jest.requireActual("../../../lib/stream-client"),
  isStreamConfigured: () => false,
}));
jest.mock("../../../lib/stream/event-channel-service", () => ({
  ...jest.requireActual("../../../lib/stream/event-channel-service"),
  removeUsersFromEventChannel: jest.fn(async () => ({ failedUserIds: [] })),
}));

import { enumerateIncident } from "../../../lib/booking/platform-incidents";
import {
  INCIDENT_REFUND_KEY_PREFIX,
  INCIDENT_UNDATED_SEAT_PREFIX,
} from "../../../lib/booking/incident-keys";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { sweepConductRemovalDeadlines } from "../../../lib/support/conduct-removal-case";
import { liftBlockTx } from "../../../lib/booking/seat-removal-lift";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";

refundOnRowsEachTest();

const CLASS = { price: 800_000, sessions: 8, delivered: 2 };

const until = (at: number) =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, at - Date.now())));

/** Places session 3 at [startsAt, endsAt]. */
const placeSession = (occurrenceId: string, startsAt: Date, endsAt: Date) =>
  prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { startsAt, endsAt },
  });

/** A session a random early-hours window `daysAgo` back, so no other suite's incident or session overlaps it. */
async function isolatedPast(occurrenceId: string, daysAgo: number) {
  const startsAt = new Date(Date.now() - daysAgo * 86_400_000);
  startsAt.setUTCHours(
    3,
    Math.floor(Math.random() * 55),
    Math.floor(Math.random() * 60),
  );
  await placeSession(
    occurrenceId,
    startsAt,
    new Date(startsAt.getTime() + 3 * 60_000),
  );
  return startsAt;
}

/** The attendance settlement's verdict on an ended session. */
const completes = (occurrenceId: string) =>
  prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { completionStatus: "COMPLETED" },
  });

/** Declares an incident over [from, to] and walks it as a run two hours later would. */
async function declareIncident(from: Date, to: Date, userId: string) {
  const incident = await prisma.platformIncident.create({
    data: {
      startsAt: from,
      endsAt: to,
      reason: `db tier ${randomUUID()}`,
      declaredByUserId: userId,
    },
  });
  const failures: unknown[] = [];
  const walk = () =>
    enumerateIncident(
      incident,
      {
        limit: 10,
        pastDeadline: () => false,
        now: new Date(Date.now() + 2 * HOUR_MS),
      },
      {
        voided: 0,
        remediesCreated: 0,
        failed: (_id, error) => failures.push(error),
      },
    );
  expect(await walk()).toBe(true);
  expect(failures).toEqual([]);
  return { incidentId: incident.id, walk };
}

const incidentRefundsOn = (paymentId: string) =>
  prisma.refund.findMany({
    where: { paymentId, dedupeKey: { startsWith: INCIDENT_REFUND_KEY_PREFIX } },
    select: { amountPaise: true },
  });

/** The seat's latest SEAT history row, as [reason, instant]. */
const releaseRow = async (paymentId: string) => {
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { paymentId },
    select: { id: true },
  });
  const row = await prisma.bookingStatusHistory.findFirstOrThrow({
    where: { entity: "SEAT", entityId: seat.id, toStatus: "CANCELLED" },
    orderBy: { createdAt: "desc" },
    select: { reason: true, createdAt: true },
  });
  return [row.reason, row.createdAt] as const;
};

describe("an incident on a cancelled class pays a released seat only for a session it had by its release", () => {
  it("banned while session 3 runs, the class cancelled, session 3 voided: the ban's ₹6,000 and no incident refund", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS);
    const seat = await seatClassBuyer(cls, CLASS);
    const s3 = cls.occurrenceIds[CLASS.delivered];
    const startsAt = new Date(Date.now() - 2 * 60_000);
    const endsAt = new Date(Date.now() + 3_000);
    await placeSession(s3, startsAt, endsAt);

    expect((await banLearner(seat.userId)).failures).toEqual([]);
    const [reason, releasedAt] = await releaseRow(seat.paymentId);
    expect(reason).toBe("banned");
    expect(releasedAt < endsAt).toBe(true);
    await sweepOwed(seat.paymentId);
    await until(endsAt.getTime() + 200);
    await completes(s3);
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    await declareIncident(
      new Date(startsAt.getTime() + 60_000),
      new Date(startsAt.getTime() + 61_000),
      host.userId,
    );
    await sweepOwed(seat.paymentId);
    await sweepOwed(seat.paymentId);

    expect(await incidentRefundsOn(seat.paymentId)).toEqual([]);
    expect(await refundedPaise(seat.paymentId)).toBe(600_000);
  }, 60_000);

  it("removed for conduct before session 3, the removal lapsed, the block lifted while it ran, the class cancelled, session 3 voided: the lapse's ₹6,000 and no incident refund", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS);
    const seat = await seatClassBuyer(cls, CLASS);
    const s3 = cls.occurrenceIds[CLASS.delivered];
    const startsAt = new Date(Date.now() + 4_000);
    const endsAt = new Date(startsAt.getTime() + 3_000);
    await placeSession(s3, startsAt, endsAt);

    await removeAttendeeForConduct({
      appointmentId: cls.appointmentId,
      targetUserId: seat.userId,
      actorUserId: host.userId,
      reason: "HARASSMENT",
      authorizeTx: async () => true,
      note: "Abusive messages in chat",
    });
    const [reason, releasedAt] = await releaseRow(seat.paymentId);
    expect(reason).toBe("conduct_removal");
    expect(releasedAt < startsAt).toBe(true);
    const errors: string[] = [];
    await sweepConductRemovalDeadlines({
      limit: 50,
      now: new Date(Date.now() + 73 * HOUR_MS),
      errors,
    });
    expect(errors).toEqual([]);
    await sweepOwed(seat.paymentId);
    expect(await refundedPaise(seat.paymentId)).toBe(600_000);

    await until(startsAt.getTime() + 500);
    await prisma.$transaction((tx) =>
      liftBlockTx(tx, {
        appointmentId: cls.appointmentId,
        userId: seat.userId,
        actorUserId: host.userId,
      }),
    );
    const lifted = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { paymentId: seat.paymentId },
      select: { updatedAt: true },
    });
    // The lift is a later write to the released seat, during the session.
    expect(lifted.updatedAt >= startsAt).toBe(true);
    await until(endsAt.getTime() + 200);
    await completes(s3);
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    await declareIncident(
      new Date(startsAt.getTime() + 1_000),
      new Date(startsAt.getTime() + 2_000),
      host.userId,
    );
    await sweepOwed(seat.paymentId);
    await sweepOwed(seat.paymentId);

    expect(await incidentRefundsOn(seat.paymentId)).toEqual([]);
    expect(await refundedPaise(seat.paymentId)).toBe(600_000);
  }, 60_000);

  it("banned after session 3 ended, the class cancelled, session 3 voided: the ban's ₹5,000 and the incident's ₹1,000", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS);
    const seat = await seatClassBuyer(cls, CLASS);
    const s3 = cls.occurrenceIds[CLASS.delivered];
    const startsAt = await isolatedPast(s3, 1);
    await completes(s3);

    expect((await banLearner(seat.userId)).failures).toEqual([]);
    await sweepOwed(seat.paymentId);
    expect(await refundedPaise(seat.paymentId)).toBe(500_000);
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    await declareIncident(
      new Date(startsAt.getTime() + 60_000),
      new Date(startsAt.getTime() + 2 * 60_000),
      host.userId,
    );
    await sweepOwed(seat.paymentId);
    await sweepOwed(seat.paymentId);

    expect(
      (await incidentRefundsOn(seat.paymentId)).map((r) =>
        Number(r.amountPaise),
      ),
    ).toEqual([100_000]);
    expect(await refundedPaise(seat.paymentId)).toBe(600_000);
  });

  it("a seat released before release times were recorded, the class cancelled, a delivered session voided: no incident refund and one item for an operator, written once", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS);
    const seat = await seatClassBuyer(cls, CLASS);
    const s3 = cls.occurrenceIds[CLASS.delivered];
    const startsAt = await isolatedPast(s3, 1);
    await completes(s3);
    // Released by a door that wrote no SEAT row.
    await prisma.appointmentParticipant.updateMany({
      where: { paymentId: seat.paymentId },
      data: { status: "CANCELLED" },
    });
    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
    const before = await refundedPaise(seat.paymentId);

    const { walk } = await declareIncident(
      new Date(startsAt.getTime() + 60_000),
      new Date(startsAt.getTime() + 2 * 60_000),
      host.userId,
    );
    await walk();
    await sweepOwed(seat.paymentId);

    expect(await incidentRefundsOn(seat.paymentId)).toEqual([]);
    expect(await refundedPaise(seat.paymentId)).toBe(before);
    const correlationId = `${INCIDENT_UNDATED_SEAT_PREFIX}${s3}:${seat.paymentId}`;
    expect(await prisma.systemEvent.count({ where: { correlationId } })).toBe(
      1,
    );
    expect(
      (await readRefundNeedsHuman())
        .filter((item) => item.paymentId === seat.paymentId)
        .map((item) => [item.kind, item.unitPaise]),
    ).toEqual([["incident-undated-seat", 100_000]]);
  });
});
