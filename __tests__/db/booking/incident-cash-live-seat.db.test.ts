/**
 * A platform incident's cash refund on a class or webinar seat never overlaps a
 * live seat's undelivered share, on real Postgres, at the code that stamps it:
 *  - a live class gets no cash under the incident's key;
 *  - a cancelled class pays cash only after its cancel ended every seat, so no
 *    door releases a seat there afterwards;
 *  - a webinar seat is paid while still live, once its one session has ended,
 *    but always its whole balance, so a later release finds nothing to return.
 * This is why a seat's share can keep an incident's refund apart from its
 * sessions without paying a session twice.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { seedWebinar } from "./harness-seats";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";

import { enumerateIncident } from "../../../lib/booking/platform-incidents";
import {
  INCIDENT_REFUND_KEY_PREFIX,
  incidentRefundKey,
} from "../../../lib/booking/incident-keys";
import { refundIncidentSeat } from "../../../lib/payments/operations/incident-refunds";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import { releasedSeatOwedTx } from "../../../lib/payments/operations/event-refunds";
import {
  owedBalancePaise,
  REFUNDABLE_BALANCE_SELECT,
} from "../../../lib/payments/refundable-balance";
import { LIVE_PARTICIPANT_STATUSES } from "../../../lib/booking/participants";

refundOnRowsEachTest();

/** 8 sessions for ₹8,000 a seat, 2 delivered. */
const CLASS = { price: 800_000, sessions: 8, delivered: 2 };

/** Moves a session to a random early-hours window `daysAgo` back, so no other suite's incident or session overlaps it. */
async function isolate(occurrenceId: string, daysAgo: number) {
  const startsAt = new Date(Date.now() - daysAgo * 86_400_000);
  startsAt.setUTCHours(
    2,
    Math.floor(Math.random() * 55),
    Math.floor(Math.random() * 60),
  );
  const endsAt = new Date(startsAt.getTime() + 3 * 60_000);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { startsAt, endsAt },
  });
  return startsAt;
}

/** Declares an incident inside the minute after `startsAt` and walks it to completion. */
async function declareOver(startsAt: Date, userId: string) {
  const incident = await prisma.platformIncident.create({
    data: {
      startsAt: new Date(startsAt.getTime() + 60_000),
      endsAt: new Date(startsAt.getTime() + 2 * 60_000),
      reason: `db tier ${randomUUID()}`,
      declaredByUserId: userId,
    },
  });
  const failures: unknown[] = [];
  const complete = await enumerateIncident(
    incident,
    { limit: 10, pastDeadline: () => false, now: new Date() },
    {
      voided: 0,
      remediesCreated: 0,
      failed: (_id, error) => failures.push(error),
    },
  );
  expect(failures).toEqual([]);
  expect(complete).toBe(true);
  return incident.id;
}

/** Money moved or owed on the payment under an incident's key. */
async function incidentMoneyOn(paymentId: string) {
  const [payment, refunds] = await Promise.all([
    prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { refundOwedKey: true },
    }),
    prisma.refund.count({
      where: {
        paymentId,
        dedupeKey: { startsWith: INCIDENT_REFUND_KEY_PREFIX },
      },
    }),
  ]);
  return {
    marker: payment.refundOwedKey?.startsWith(INCIDENT_REFUND_KEY_PREFIX)
      ? payment.refundOwedKey
      : null,
    refunds,
  };
}

/** A moderation ban on the seat's learner, through the real door. */
async function ban(userId: string) {
  const [consultant, consultee] = await Promise.all([
    prisma.consultantProfile.findFirst({
      where: { userId },
      select: { id: true },
    }),
    prisma.consulteeProfile.findFirst({
      where: { userId },
      select: { id: true },
    }),
  ]);
  await prisma.user.update({
    where: { id: userId },
    data: {
      consultantProfileId: consultant?.id ?? null,
      consulteeProfileId: consultee?.id ?? null,
    },
  });
  const admin = await seedHost();
  return cancelFutureEngagementsForUser(userId, {
    initiatedByUserId: admin.userId,
  });
}

describe("an incident's cash refund on an event seat never overlaps a live seat's undelivered share", () => {
  it("a live class: the incident voids a delivered session and pays no cash under its key, whatever the seat is owed later", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS);
    const seat = await seatClassBuyer(cls, CLASS);
    const startsAt = await isolate(cls.occurrenceIds[0], 12);

    await declareOver(startsAt, host.userId);

    expect(
      await prisma.incidentRemedy.findMany({
        where: { occurrenceId: cls.occurrenceIds[0], userId: seat.userId },
        select: { kind: true },
      }),
    ).toEqual([{ kind: "CLASS_EXISTING" }]);
    expect(await incidentMoneyOn(seat.paymentId)).toEqual({
      marker: null,
      refunds: 0,
    });
  });

  it("a cancelled class: the host's cancel ends every seat in its commit, so the cash the incident pays later is on a seat no door can release", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS);
    const seat = await seatClassBuyer(cls, CLASS);
    const startsAt = await isolate(cls.occurrenceIds[0], 13);

    const res = await hostCancels(host, cls.appointmentId);
    expect(res.status).toBe(200);
    expect(
      await prisma.appointmentParticipant.count({
        where: {
          appointmentId: cls.appointmentId,
          role: "CONSULTEE",
          status: { in: LIVE_PARTICIPANT_STATUSES },
        },
      }),
    ).toBe(0);
    const refundedByCancel = await refundedPaise(seat.paymentId);

    const incidentId = await declareOver(startsAt, host.userId);
    const key = incidentRefundKey(
      incidentId,
      cls.occurrenceIds[0],
      seat.userId,
    );
    expect((await incidentMoneyOn(seat.paymentId)).marker).toBe(key);

    const summary = await ban(seat.userId);
    expect(summary.failures).toEqual([]);
    expect(summary.attendeeRemovals).toBe(0);
    // The cancel's undelivered share and the incident's unit for a delivered session: nothing else.
    expect(await refundedPaise(seat.paymentId)).toBe(refundedByCancel);
  });

  it("a webinar seat: the incident pays the still-live seat its whole balance once the session has ended, so the seat's share is nothing whoever releases it", async () => {
    const webinar = await seedWebinar({
      capacity: 10,
      price: 100_000,
      startsAt: new Date(Date.now() - 3 * 60 * 60_000),
    });
    const seat = await seatClassBuyer(webinar, { price: 100_000, sessions: 1 });
    const occurrence = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId },
      select: { id: true, startsAt: true },
    });

    const incidentId = await declareOver(
      occurrence.startsAt,
      webinar.host.userId,
    );
    await expect(
      refundIncidentSeat({
        incidentId,
        occurrenceId: occurrence.id,
        userId: seat.userId,
        paymentId: seat.paymentId,
        trialId: null,
      }),
    ).resolves.toEqual({ kind: "done", refundedPaise: 100_000 });

    // The seat is still live when the incident pays it: the guard is that the incident took the whole balance.
    const participant = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { paymentId: seat.paymentId },
      select: { status: true },
    });
    expect(LIVE_PARTICIPANT_STATUSES).toContain(participant.status);
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: seat.paymentId },
      select: {
        id: true,
        amountPaise: true,
        paymentIntent: true,
        createdAt: true,
        refundOwedKey: true,
        ...REFUNDABLE_BALANCE_SELECT,
      },
    });
    expect(payment.refundOwedKey).toBeNull();
    expect(owedBalancePaise(Number(payment.amountPaise), payment)).toBe(0);
    // Whichever door releases the seat later, the one share function finds nothing to return.
    await expect(
      prisma.$transaction((tx) =>
        releasedSeatOwedTx(tx, {
          appointmentId: webinar.appointmentId,
          userId: seat.userId,
          payment,
          releasedAt: new Date(),
          cause: "moderation",
        }),
      ),
    ).resolves.toBeNull();
    expect(await refundedPaise(seat.paymentId)).toBe(100_000);
  });
});
