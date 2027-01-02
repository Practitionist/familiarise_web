/**
 * The hourly reconcile's double-booking scan reads what every occupancy reader
 * reads, on real Postgres: a session its host cancelled and a hold whose
 * pay-link has lapsed no longer hold their time, so a booking made over either
 * is not a finding; a live unpaid hold over a confirmed session still is.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  overlappingOccupyingPairs,
  seedLearner,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "./harness";
import { sqlSentBy } from "./harness-statements";
import { reconcileOccurrenceAvailability } from "../../../scripts/appointments/reconcile-occurrence-availability";

/** What one run reports for `host`; the scan reads every host and suites share the database. */
async function findingsFor(host: SeededHost) {
  const result = await reconcileOccurrenceAvailability();
  expect(result.errors).toEqual([]);
  return result.doubleBookings.filter(
    (finding) => finding.expertId === host.userId,
  );
}

const hourFrom = (startsAt: Date) => ({
  startsAt,
  endsAt: new Date(startsAt.getTime() + HOUR_MS),
});

/** A live class with one confirmed session at `startsAt`. */
async function seedClassSession(host: SeededHost, startsAt: Date) {
  const plan = await prisma.classPlan.create({
    data: {
      title: `Database tier class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(100_000),
      totalSessions: 1,
      expertProfileId: host.expertProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: { classPlanId: plan.id, status: "SCHEDULED" },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: cls.id },
  });
  const occurrence = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      ...hourFrom(startsAt),
      isTentative: false,
      expertProfileId: host.expertProfileId,
      completionStatus: "SCHEDULED",
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: appointment.id,
      userId: host.userId,
      role: "EXPERT",
      status: "CONFIRMED",
    },
  });
  return { appointmentId: appointment.id, occurrenceId: occurrence.id };
}

describe("reconcile double-booking scan × freed host time", () => {
  it("reports nothing when a host books over a class session they cancelled", async () => {
    const host = await seedHost();
    const startsAt = futureAt(12, 10);
    const session = await seedClassSession(host, startsAt);
    // The class-session cancel's shape: the row stays under a SCHEDULED class, stamped cancelled by the host.
    await prisma.$executeRaw`UPDATE "AppointmentOccurrence" SET "hostCancelledAt" = now(), "completionStatus" = 'CANCELLED' WHERE id = ${session.occurrenceId}`;
    await seedOneToOne(
      "consultation",
      host,
      await seedLearner(),
      hourFrom(startsAt),
      { status: "APPROVED", isTentative: false },
    );

    expect(await findingsFor(host)).toEqual([]);
    expect(await overlappingOccupyingPairs(host.expertProfileId)).toBe(0);
  });

  it("reports nothing when the time under a lapsed pay-link is booked again", async () => {
    const host = await seedHost();
    const startsAt = futureAt(13, 10);
    // Approved and never paid: the link's deadline has passed and no sweep has tidied the row yet.
    await seedOneToOne(
      "consultation",
      host,
      await seedLearner(),
      hourFrom(startsAt),
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: {
          status: "PENDING",
          expiresAt: new Date(Date.now() - 60_000),
        },
      },
    );
    await seedOneToOne(
      "mentorship",
      host,
      await seedLearner(),
      hourFrom(startsAt),
      { status: "APPROVED", isTentative: false },
    );

    expect(await findingsFor(host)).toEqual([]);
  });

  it("still reports a live unpaid hold over a confirmed session", async () => {
    const host = await seedHost();
    const startsAt = futureAt(14, 10);
    const confirmed = await seedOneToOne(
      "mentorship",
      host,
      await seedLearner(),
      hourFrom(startsAt),
      { status: "APPROVED", isTentative: false },
    );
    // Unpaid but committed: the pay-link is still open.
    const held = await seedOneToOne(
      "consultation",
      host,
      await seedLearner(),
      hourFrom(startsAt),
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: { status: "PENDING" },
      },
    );

    const findings = await findingsFor(host);

    expect(findings).toHaveLength(1);
    expect([...findings[0].appointments].sort()).toEqual(
      [confirmed.appointmentId, held.appointmentId].sort(),
    );
  });
});

it("confirms a paid session left unconfirmed only when neither person has another booking then", async () => {
  const seedPaid = async (
    days: number,
    clash: "none" | "expert" | "learner",
  ) => {
    const host = await seedHost();
    const learner = await seedLearner();
    const window = hourFrom(futureAt(days, 10));
    if (clash !== "none") {
      // A live unpaid hold, which no database constraint compares.
      await seedOneToOne(
        "consultation",
        clash === "expert" ? host : await seedHost(),
        clash === "learner" ? learner : await seedLearner(),
        window,
        {
          status: "APPROVED_PENDING_PAYMENT",
          bookingSource: "REQUEST_SUBMITTED",
          isTentative: true,
          payment: {
            status: "PENDING",
            expiresAt: new Date(Date.now() + HOUR_MS),
          },
        },
      );
    }
    return seedOneToOne("consultation", host, learner, window, {
      status: "APPROVED",
      isTentative: true,
      participantStatus: "CONFIRMED",
      payment: { status: "SUCCEEDED", expiresAt: null },
    });
  };
  const free = await seedPaid(15, "none");
  const expertBusy = await seedPaid(16, "expert");
  const learnerBusy = await seedPaid(17, "learner");

  await reconcileOccurrenceAvailability();

  const tentative = async (id: string) =>
    (
      await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id },
        select: { isTentative: true },
      })
    ).isTentative;
  expect(await tentative(free.occurrenceId)).toBe(false);
  expect(await tentative(expertBusy.occurrenceId)).toBe(true);
  expect(await tentative(learnerBusy.occurrenceId)).toBe(true);
});

it("reads each page of sessions and their experts in one statement", async () => {
  const host = await seedHost();
  const { appointmentId } = await seedClassSession(host, futureAt(20, 10));
  // More sessions than one page holds, half an hour each.
  const firstAt = futureAt(21, 0).getTime();
  await prisma.appointmentOccurrence.createMany({
    data: Array.from({ length: 501 }, (_, i) => ({
      appointmentId,
      ordinal: i + 2,
      startsAt: new Date(firstAt + i * HOUR_MS),
      endsAt: new Date(firstAt + (i + 0.5) * HOUR_MS),
      isTentative: false,
      expertProfileId: host.expertProfileId,
      completionStatus: "SCHEDULED" as const,
    })),
  });
  // Held over the last of them, so only a scan that reaches it finds the pair.
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId,
      ordinal: 503,
      startsAt: new Date(firstAt + 500.25 * HOUR_MS),
      endsAt: new Date(firstAt + 501 * HOUR_MS),
      isTentative: true,
      completionStatus: "SCHEDULED",
    },
  });

  let found = 0;
  const sent = await sqlSentBy(async () => {
    found = (await findingsFor(host)).length;
  });
  await prisma.appointmentOccurrence.deleteMany({ where: { appointmentId } });

  expect(found).toBe(1);
  expect(
    sent.filter((sql) =>
      /^SELECT "public"\."(ClassPlan|ConsultationPlan|User)"/.test(sql),
    ),
  ).toEqual([]);
});
