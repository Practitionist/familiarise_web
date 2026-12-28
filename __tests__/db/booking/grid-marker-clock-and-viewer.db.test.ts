/**
 * The availability grid's change marker on the real statement: a request whose
 * hold lapses by the clock, and a buyer whose own hosted or co-hosted calendar
 * changes, both move the tag.
 */
import { afterAll, describe, expect, it } from "vitest";
import prisma from "../../../lib/prisma";
import {
  availabilityGridEtag,
  readAvailabilityGridMarker,
} from "../../../lib/scheduling/availabilityGridMarker";
import {
  HOUR_MS,
  futureAt,
  seedDualRole,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";
import { seedClassUnderWay } from "./harness-class-series";

const DAY_MS = 24 * HOUR_MS;
const WINDOW = {
  startsAt: new Date(Date.now() - DAY_MS),
  endsAt: new Date(Date.now() + 60 * DAY_MS),
};
const UPCOMING_CLASS = { price: 500_000, sessions: 2, delivered: 0 };

afterAll(() => prisma.$disconnect());

async function read(expertId: string, viewerUserId: string | null) {
  const marker = await readAvailabilityGridMarker(
    prisma,
    expertId,
    viewerUserId,
    WINDOW,
  );
  if (!marker) throw new Error("the expert has no marker");
  const etag = availabilityGridEtag(marker, {
    expertId,
    startIso: WINDOW.startsAt.toISOString(),
    endIso: WINDOW.endsAt.toISOString(),
    timezone: "Asia/Kolkata",
    includeAppointmentDetails: false,
    learnerUserId: viewerUserId,
    leadBucket: 1,
    leadMs: HOUR_MS,
  });
  return { marker, etag };
}

/** An unanswered request asked for `agoMs` ago, on the host's calendar. */
async function seedRequest(
  kind: "consultation" | "mentorship",
  agoMs: number,
  bookingSource: "REQUEST_SUBMITTED" | "DIRECT_CHECKOUT" = "REQUEST_SUBMITTED",
) {
  const host = await seedHost();
  const startsAt = futureAt(10, 9);
  const seeded = await seedOneToOne(
    kind,
    host,
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "PENDING", bookingSource, isTentative: true },
  );
  const requestedAt = new Date(Date.now() - agoMs);
  if (seeded.consultationId) {
    await prisma.consultation.update({
      where: { id: seeded.consultationId },
      data: { requestedAt },
    });
  } else if (seeded.mentorshipId) {
    await prisma.mentorship.update({
      where: { id: seeded.mentorshipId },
      data: { requestedAt },
    });
  }
  return { host, requestedAt, ...seeded };
}

describe("a request's hold window", () => {
  it.each([
    ["consultation", 2 * DAY_MS],
    ["mentorship", 30 * DAY_MS],
  ] as const)(
    "carries a %s request's deadline until it passes",
    async (kind, holdMs) => {
      const live = await seedRequest(kind, HOUR_MS);
      const before = await read(live.host.expertProfileId, null);
      expect(before.marker.nextHoldExpiry).toEqual(
        new Date(live.requestedAt.getTime() + holdMs),
      );

      const lapsed = await seedRequest(kind, holdMs + HOUR_MS);
      const after = await read(lapsed.host.expertProfileId, null);
      expect(after.marker.nextHoldExpiry).toBeNull();
    },
  );

  it("leaves out a booking that is being moved, which keeps its time", async () => {
    const moving = await seedRequest("consultation", HOUR_MS);
    await prisma.appointmentOccurrence.update({
      where: { id: moving.occurrenceId },
      data: { completionStatus: "RESCHEDULED" },
    });
    const { marker } = await read(moving.host.expertProfileId, null);
    expect(marker.nextHoldExpiry).toBeNull();
  });

  it("leaves out a checkout, whose payment decides", async () => {
    const checkout = await seedRequest(
      "consultation",
      HOUR_MS,
      "DIRECT_CHECKOUT",
    );
    const { marker } = await read(checkout.host.expertProfileId, null);
    expect(marker.nextHoldExpiry).toBeNull();
  });
});

describe("a buyer who is also an expert", () => {
  it("moves the tag when they accept a co-host place on someone else's class", async () => {
    const owner = await seedHost();
    const viewer = await seedDualRole();
    const { classId } = await seedClassUnderWay(
      await seedHost(),
      UPCOMING_CLASS,
    );
    const { classPlanId } = await prisma.class.findUniqueOrThrow({
      where: { id: classId },
      select: { classPlanId: true },
    });
    const invitation = await prisma.collaborator.create({
      data: {
        expertProfileId: viewer.expertProfileId,
        collaboratorType: "CLASS",
        classPlanId,
        role: "CO_INSTRUCTOR",
        tier: "PRESENTER",
        revenueShareBps: 1000,
      },
    });
    const invited = await read(owner.expertProfileId, viewer.userId);
    expect(invited.marker.slotRowCount).toBe(0);

    await prisma.collaborator.update({
      where: { id: invitation.id },
      data: { status: "ACCEPTED" },
    });
    const accepted = await read(owner.expertProfileId, viewer.userId);
    expect(accepted.marker.slotRowCount).toBe(UPCOMING_CLASS.sessions);
    expect(accepted.etag).not.toBe(invited.etag);
  });

  it("moves the tag when their own class gains sessions, and for nobody else", async () => {
    const owner = await seedHost();
    const viewer = await seedDualRole();
    const viewerBefore = await read(owner.expertProfileId, viewer.userId);
    const publicBefore = await read(owner.expertProfileId, null);

    await seedClassUnderWay(viewer, UPCOMING_CLASS);

    const viewerAfter = await read(owner.expertProfileId, viewer.userId);
    expect(viewerAfter.marker.slotRowCount).toBe(UPCOMING_CLASS.sessions);
    expect(viewerAfter.etag).not.toBe(viewerBefore.etag);
    expect((await read(owner.expertProfileId, null)).etag).toBe(
      publicBefore.etag,
    );
  });

  it("moves the tag when their seat changes and no other row does", async () => {
    const owner = await seedHost();
    const learner = await seedLearner();
    const startsAt = futureAt(5, 9);
    const { appointmentId } = await seedOneToOne(
      "consultation",
      await seedHost(),
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      { status: "APPROVED", isTentative: false },
    );
    const before = await read(owner.expertProfileId, learner.userId);
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId, userId: learner.userId },
      data: { status: "HELD" },
    });
    const after = await read(owner.expertProfileId, learner.userId);
    expect(after.etag).not.toBe(before.etag);
  });
});
