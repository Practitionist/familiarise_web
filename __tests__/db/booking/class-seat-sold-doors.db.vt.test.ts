/**
 * Which seat owns a class session, at each door that decides it, on real Postgres: an ₹8,000 class of 8
 * sessions (₹1,000 each), session 1 held ten days ago, session 2 cancelled by the host nine days ago and owed
 * its make-up, sessions 3 to 8 ahead. Ada paid ₹7,000 after session 2's original time and owns sessions 2 to 8;
 * Ben paid ₹6,000 for sessions 3 to 8; Cy's paid seat stores no list. Every door reads the stored list.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay } from "./harness-class-series.vt";
import { refundOnRowsEachTest } from "./harness-refunds.vt";
import { declareIncident } from "./harness-release-doors.vt";
import { trackIncident } from "./harness-incident";
import {
  ADA_SOLD,
  BEN_SOLD,
  classWithSession2Owed,
  daysAgo,
  itemsFor,
  makeUpAhead,
  makeUpHeld,
  paidSeat,
  seatsOn,
  UNIT,
} from "./harness-sold-seats.vt";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);

import { assertSessionRefundable } from "../../../lib/backoffice/refund-doors";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import { enumerateIncident } from "../../../lib/booking/platform-incidents";
import { incidentRefundKey } from "../../../lib/booking/incident-keys";
import { releasedSeatOwedTx } from "../../../lib/payments/operations/event-refunds";

refundOnRowsEachTest();

const markerOf = async (paymentId: string) => {
  const row = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });
  return {
    refundOwedKey: row.refundOwedKey,
    refundOwedPaise: row.refundOwedPaise,
  };
};

/** An incident over the session that started at `startsAt`. */
const incidentOver = (startsAt: Date, userId: string) =>
  declareIncident(
    new Date(startsAt.getTime() + 60_000),
    new Date(startsAt.getTime() + 2 * 60_000),
    userId,
  );

/** Declares an incident over the session that started at `startsAt`; each walk answers whether it finished and why it could not decide `occurrenceId`. */
async function incidentRecordingFailures(
  startsAt: Date,
  userId: string,
  occurrenceId: string,
) {
  const incident = await prisma.platformIncident.create({
    data: {
      startsAt: new Date(startsAt.getTime() + 60_000),
      endsAt: new Date(startsAt.getTime() + 2 * 60_000),
      reason: `db tier ${randomUUID()}`,
      declaredByUserId: userId,
    },
  });
  trackIncident(incident.id);
  return async () => {
    const failures: unknown[] = [];
    const complete = await enumerateIncident(
      incident,
      {
        limit: 10,
        pastDeadline: () => false,
        now: new Date(Date.now() + 2 * HOUR_MS),
      },
      {
        voided: 0,
        remediesCreated: 0,
        // Another suite's session can share the window; only this one's are kept.
        failed: (id, error) => {
          if (id === occurrenceId) failures.push(error);
        },
      },
    );
    return { complete, failures };
  };
}

describe("the operator's refund of one session", () => {
  it("admits Ada's session 2 though it predates her purchase, refuses Ben session 2's make-up, and refuses Cy's seat, telling the team once", async () => {
    const cls = await classWithSession2Owed();
    const { ada, ben, cy } = await seatsOn(cls);
    const makeUp = await makeUpAhead(cls);
    const ask = (
      seat: { paymentId: string },
      occurrenceId: string,
    ): Promise<void> =>
      assertSessionRefundable({
        paymentId: seat.paymentId,
        occurrenceId,
        dedupeKey: occurrenceRefundKey(occurrenceId, seat.paymentId),
        amountPaise: UNIT,
      });

    await expect(ask(ada, cls.session2)).resolves.toBeUndefined();
    await expect(ask(ada, makeUp.id)).resolves.toBeUndefined();
    await expect(ask(ben, makeUp.id)).rejects.toMatchObject({
      code: "SESSION_NOT_SOLD",
    });
    await expect(ask(ben, cls.occurrenceIds[2])).resolves.toBeUndefined();
    await expect(ask(cy, makeUp.id)).rejects.toMatchObject({
      code: "SEAT_SESSIONS_UNKNOWN",
    });
    await expect(ask(cy, makeUp.id)).rejects.toMatchObject({
      code: "SEAT_SESSIONS_UNKNOWN",
    });
    expect(await itemsFor(cy.seatId)).toBe(1);
  });
});

describe("an incident over session 2's make-up after the class was cancelled", () => {
  it("stamps Ada one ₹1,000 unit and Ben nothing", async () => {
    const cls = await classWithSession2Owed();
    const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
    const ben = await paidSeat(cls, 6 * UNIT, BEN_SOLD);
    const makeUp = await makeUpHeld(cls);
    // Hand-set: the class was cancelled after the make-up ran, with nothing refunded yet.
    await prisma.class.update({
      where: { id: cls.classId },
      data: { status: "CANCELLED" },
    });
    await prisma.bookingStatusHistory.create({
      data: {
        entity: "CLASS",
        entityId: cls.classId,
        appointmentId: cls.appointmentId,
        fromStatus: "SCHEDULED",
        toStatus: "CANCELLED",
      },
    });

    const { incidentId } = await incidentOver(makeUp.startsAt, cls.host.userId);

    expect(await markerOf(ada.paymentId)).toEqual({
      refundOwedKey: incidentRefundKey(incidentId, makeUp.id, ada.userId),
      refundOwedPaise: UNIT,
    });
    expect(await markerOf(ben.paymentId)).toEqual({
      refundOwedKey: null,
      refundOwedPaise: null,
    });
  });

  it("keeps the session for a person when a paid seat stores no list: nothing voided, nobody paid, the team told once", async () => {
    const cls = await classWithSession2Owed();
    const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
    const cy = await paidSeat(cls, 8 * UNIT, [], 20);
    const makeUp = await makeUpHeld(cls, 7);
    await prisma.class.update({
      where: { id: cls.classId },
      data: { status: "CANCELLED" },
    });
    const { complete, failures } = await (
      await incidentRecordingFailures(
        makeUp.startsAt,
        cls.host.userId,
        makeUp.id,
      )
    )();

    expect(complete).toBe(false);
    expect(failures).toEqual([
      expect.objectContaining({ code: "SEAT_SESSIONS_UNKNOWN" }),
    ]);
    const row = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: makeUp.id },
      select: { completionStatus: true },
    });
    expect(row.completionStatus).toBe("COMPLETED");
    expect((await markerOf(ada.paymentId)).refundOwedKey).toBeNull();
    expect(await itemsFor(cy.seatId)).toBe(1);
  });
});

it("a released seat's share nets an incident's refund for a session it was sold before it joined: Ada, session 3 held, is owed ₹5,000", async () => {
  // Sessions 1 to 3 held ten, nine and eight days ago; Ada joined between sessions 2 and 3.
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 8 * UNIT,
    sessions: 8,
    delivered: 3,
  });
  const session2 = cls.occurrenceIds[1];
  // Hand-set: an outage voided session 2, owed when Ada bought, and an incident refunded her its ₹1,000.
  await prisma.appointmentOccurrence.update({
    where: { id: session2 },
    data: {
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      voidedAt: daysAgo(8.9),
    },
  });
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  await prisma.refund.create({
    data: {
      paymentId: ada.paymentId,
      amountPaise: BigInt(UNIT),
      status: "SUCCEEDED",
      refundId: `rfnd_incident_${randomUUID()}`,
      dedupeKey: incidentRefundKey(randomUUID(), session2, ada.userId),
      paymentGateway: "RAZORPAY",
    },
  });
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: ada.paymentId },
  });

  const owed = await prisma.$transaction((tx) =>
    releasedSeatOwedTx(tx, {
      appointmentId: cls.appointmentId,
      userId: ada.userId,
      payment: { ...payment, refunds: [], disputes: [] },
      releasedAt: new Date(),
      cause: "database tier",
    }),
  );

  // Seven ₹1,000 sessions, session 3 delivered, session 2 already refunded by the incident.
  expect(owed).toEqual({ amountPaise: 5 * UNIT });
});

describe("an incident on a live class", () => {
  it("owes session 2's make-up to Ada alone", async () => {
    const cls = await classWithSession2Owed();
    const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
    await paidSeat(cls, 6 * UNIT, BEN_SOLD);
    const makeUp = await makeUpHeld(cls);

    await incidentOver(makeUp.startsAt, cls.host.userId);

    const remedies = await prisma.incidentRemedy.findMany({
      where: { occurrenceId: makeUp.id },
      select: { userId: true, kind: true },
    });
    expect(remedies).toEqual([{ userId: ada.userId, kind: "CLASS_EXISTING" }]);
  });

  it("keeps the session for a person when a paid seat stores no list: nothing voided, no remedy, the team told once", async () => {
    const cls = await classWithSession2Owed();
    await paidSeat(cls, 7 * UNIT, ADA_SOLD);
    const cy = await paidSeat(cls, 8 * UNIT, [], 20);
    const makeUp = await makeUpHeld(cls, 7);

    const walk = await incidentRecordingFailures(
      makeUp.startsAt,
      cls.host.userId,
      makeUp.id,
    );
    for (let run = 0; run < 2; run += 1) {
      const { complete, failures } = await walk();
      expect(complete).toBe(false);
      expect(failures).toEqual([
        expect.objectContaining({ code: "SEAT_SESSIONS_UNKNOWN" }),
      ]);
    }

    const row = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: makeUp.id },
      select: { completionStatus: true },
    });
    expect(row.completionStatus).toBe("COMPLETED");
    expect(
      await prisma.incidentRemedy.count({ where: { occurrenceId: makeUp.id } }),
    ).toBe(0);
    expect(await itemsFor(cy.seatId)).toBe(1);
  });
});
