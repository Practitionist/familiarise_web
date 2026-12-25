/**
 * The booked times the Availability calendar marks, on real Postgres: confirmed
 * sessions of the coming seven days that hold the expert's time, hosted,
 * co-hosted or attended, carrying a title and the two instants only.
 */
import { describe, expect, it, vi } from "vitest";

const report = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/observability/report", () => ({
  reportSentryError: report,
}));

import prisma from "../../../lib/prisma";
import { readBookedTimes } from "../../../lib/data/expert-booked-times";
import {
  HOUR_MS,
  futureAt,
  seedDualRole,
  seedHost,
  seedLearner,
  seedOneToOne,
  type SeededHost,
  type SeededLearner,
} from "./harness";

const window = (days: number, hourUtc: number) => ({
  startsAt: futureAt(days, hourUtc),
  endsAt: futureAt(days, hourUtc, 30),
});

async function consultation(
  host: SeededHost,
  learner: SeededLearner,
  title: string,
  days: number,
  hour: number,
  shape: Partial<Parameters<typeof seedOneToOne>[4]> = {},
) {
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    window(days, hour),
    { status: "APPROVED", isTentative: false, ...shape },
  );
  await prisma.consultationPlan.update({
    where: { id: booking.planId },
    data: { title },
  });
  return booking;
}

/** A webinar of `owner` that `coHost` has accepted a seat on. */
async function coHostedWebinar(owner: SeededHost, coHost: SeededHost) {
  const plan = await prisma.webinarPlan.create({
    data: {
      title: "Co-hosted launch",
      pricePaise: BigInt(10_000),
      expertProfileId: owner.expertProfileId,
    },
  });
  const seat = await prisma.collaborator.create({
    data: {
      expertProfileId: coHost.expertProfileId,
      webinarPlanId: plan.id,
      collaboratorType: "WEBINAR",
      role: "CO_HOST",
      tier: "PRESENTER",
      revenueShareBps: 1_000,
    },
  });
  // A seat starts as an invitation; accepting it is an update.
  await prisma.collaborator.update({
    where: { id: seat.id },
    data: { status: "ACCEPTED", acceptedAt: new Date() },
  });
  const webinar = await prisma.webinar.create({
    data: { webinarPlanId: plan.id },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "WEBINAR", webinarId: webinar.id },
  });
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      ...window(3, 10),
      expertProfileId: owner.expertProfileId,
    },
  });
}

describe("readBookedTimes", () => {
  it("reads the confirmed sessions holding the expert's time over seven days", async () => {
    const me = await seedDualRole();
    const other = await seedHost();
    const learner = await seedLearner();

    const hosted = await consultation(me, learner, "Career chat", 2, 10);
    await coHostedWebinar(other, me);
    // The expert is the learner here.
    await consultation(other, me, "My own lesson", 4, 10);

    await consultation(me, learner, "Cancelled", 1, 8, {
      status: "CANCELLED",
      completionStatus: "CANCELLED",
      participantStatus: "CANCELLED",
    });
    await consultation(me, learner, "Tentative", 1, 12, { isTentative: true });
    await consultation(me, learner, "Deleted", 1, 14, {
      deletedAt: new Date(),
    });
    await consultation(me, learner, "Already over", -2, 10);
    await consultation(me, learner, "Next month", 30, 10);
    await consultation(other, learner, "Someone else's", 5, 10);
    const missed = await consultation(me, learner, "Host cancelled", 6, 10);
    await prisma.appointmentOccurrence.update({
      where: { id: missed.occurrenceId },
      data: { hostCancelledAt: new Date() },
    });

    const times = await readBookedTimes(me.expertProfileId);

    expect(times?.map((t) => t.title)).toEqual([
      "Career chat",
      "Co-hosted launch",
      "My own lesson",
    ]);
    expect(times?.[0]).toEqual({
      id: hosted.occurrenceId,
      title: "Career chat",
      startsAt: futureAt(2, 10).toISOString(),
      endsAt: futureAt(2, 10, 30).toISOString(),
    });
    for (const time of times ?? []) {
      expect(Object.keys(time).sort()).toEqual([
        "endsAt",
        "id",
        "startsAt",
        "title",
      ]);
    }
  });

  it("keeps a session in progress and drops one starting a week out", async () => {
    const me = await seedHost();
    const learner = await seedLearner();
    await consultation(me, learner, "Under way", 2, 10);
    await consultation(me, learner, "A week on", 9, 11);
    const now = new Date(futureAt(2, 10).getTime() + HOUR_MS / 4);

    const times = await readBookedTimes(me.expertProfileId, now);

    expect(times?.map((t) => t.title)).toEqual(["Under way"]);
  });

  it("is empty for an unknown profile and null when the read fails", async () => {
    await expect(
      readBookedTimes("0190a000-0000-7000-8000-000000000001"),
    ).resolves.toEqual([]);
    expect(report).not.toHaveBeenCalled();
    // Postgres refuses a malformed uuid, which is a real failed read.
    await expect(readBookedTimes("not-an-id")).resolves.toBeNull();
    expect(report).toHaveBeenCalledTimes(1);
  });
});
