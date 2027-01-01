/**
 * A time the expert proposed for a move, while the learner has not answered: the
 * expert's own grid names it and keeps it free, nobody else's grid carries it, and
 * the change marker moves when it opens, ends or lapses.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  futureAt,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";
import { publishEveryHour } from "./harness-host";
import { statementsOf } from "./harness-statements";
import { signedIn } from "../harness-signed-in";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);

import { readProposedTimes } from "../../../lib/booking/proposed-times";
import { readAvailabilityGridMarker } from "../../../lib/scheduling/availabilityGridMarker";
import { GET as readGrid } from "../../../app/api/scheduling/availability-with-allocation/[expertId]/route";

const PROPOSED = futureAt(5, 10);
const SECOND = futureAt(6, 10);

beforeEach(() => {
  signedIn.current = null;
});
afterAll(() => prisma.$disconnect());

/** A confirmed consultation whose expert has proposed `starts` and waits for the answer. */
async function seedProposal(
  starts: Date[],
  initiatorRole: "EXPERT" | "LEARNER",
) {
  const host = await seedHost();
  await publishEveryHour(host);
  const learner = await seedLearner();
  const startsAt = futureAt(3, 9);
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: true, completionStatus: "RESCHEDULED" },
  );
  const proposedById =
    initiatorRole === "EXPERT" ? host.userId : learner.userId;
  const move = await prisma.rescheduleRequest.create({
    data: {
      appointmentId: booking.appointmentId,
      openForAppointmentId: booking.appointmentId,
      initiatorRole,
      initiatedById: proposedById,
      releasedOccurrenceIds: [booking.occurrenceId],
      expiresAt: new Date(Date.now() + 48 * HOUR_MS),
      proposedTimes: {
        create: starts.map((start) => ({
          startsAt: start,
          endsAt: new Date(start.getTime() + HOUR_MS),
          proposedById,
        })),
      },
    },
  });
  const { name } = await prisma.user.findUniqueOrThrow({
    where: { id: learner.userId },
    select: { name: true },
  });
  return { host, learner, learnerName: name, moveId: move.id };
}

const signInExpert = (host: { userId: string; expertProfileId: string }) => {
  signedIn.current = {
    id: host.userId,
    role: "USER",
    expertProfileId: host.expertProfileId,
  };
};

async function grid(expertId: string, extra: string, etag?: string | null) {
  const query = `startDateInUtc=${futureAt(4, 0).toISOString()}&endDateInUtc=${futureAt(8, 0).toISOString()}&timezone=UTC${extra}`;
  const res = await readGrid(
    new NextRequest(
      `https://x.test/api/scheduling/availability-with-allocation/${expertId}?${query}`,
      { headers: etag ? { "If-None-Match": etag } : undefined },
    ),
    { params: Promise.resolve({ expertId }) },
  );
  const body = (res.status === 200 ? await res.json() : {}) as {
    data?: Record<string, { startsAt: string; bookingStatus: string }[]>;
    proposals?: unknown;
  };
  return { status: res.status, etag: res.headers.get("ETag"), body };
}

describe("a time the expert proposed", () => {
  it("is named on their own grid and stays free", async () => {
    const { host, learnerName } = await seedProposal([PROPOSED], "EXPERT");
    signInExpert(host);

    const { body } = await grid(host.expertProfileId, "&proposals=1");

    expect(body.proposals).toEqual([
      {
        startsAt: PROPOSED.toISOString(),
        endsAt: new Date(PROPOSED.getTime() + HOUR_MS).toISOString(),
        title: "Database tier consultation",
        with: learnerName,
      },
    ]);
    const cell = Object.values(body.data ?? {})
      .flat()
      .find((c) => c.startsAt === PROPOSED.toISOString());
    expect(cell?.bookingStatus).toBe("available");
  });

  it("is sent to nobody else, whatever they ask for", async () => {
    const { host, learner } = await seedProposal([PROPOSED], "EXPERT");
    const other = await seedHost();
    for (const viewer of [
      null,
      { id: learner.userId, role: "USER" as const },
      { id: other.userId, role: "USER" as const },
    ]) {
      signedIn.current = viewer;
      const { status, body } = await grid(host.expertProfileId, "&proposals=1");
      expect(status).toBe(200);
      expect(body.proposals).toBeUndefined();
    }
    // The expert's own plain read, as the public page makes it, carries none either.
    signInExpert(host);
    expect(
      (await grid(host.expertProfileId, "")).body.proposals,
    ).toBeUndefined();
  });

  it("leaves out a time the learner asked for, and one whose answer is overdue", async () => {
    const asked = await seedProposal([PROPOSED], "LEARNER");
    signInExpert(asked.host);
    expect(
      (await grid(asked.host.expertProfileId, "&proposals=1")).body.proposals,
    ).toEqual([]);

    const lapsed = await seedProposal([PROPOSED], "EXPERT");
    await prisma.rescheduleRequest.update({
      where: { id: lapsed.moveId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    signInExpert(lapsed.host);
    expect(
      (await grid(lapsed.host.expertProfileId, "&proposals=1")).body.proposals,
    ).toEqual([]);
  });

  it("moves the change marker when it ends, and only for a grid that shows it", async () => {
    const { host, moveId } = await seedProposal([PROPOSED], "EXPERT");
    signInExpert(host);
    const shown = await grid(host.expertProfileId, "&proposals=1");
    const plain = await grid(host.expertProfileId, "");
    expect(
      (await grid(host.expertProfileId, "&proposals=1", shown.etag)).status,
    ).toBe(304);

    await prisma.rescheduleRequest.update({
      where: { id: moveId },
      data: { status: "DECLINED", openForAppointmentId: null },
    });

    const after = await grid(host.expertProfileId, "&proposals=1", shown.etag);
    expect(after.status).toBe(200);
    expect(after.body.proposals).toEqual([]);
    expect((await grid(host.expertProfileId, "", plain.etag)).status).toBe(304);
  });

  it("moves the change marker when it lapses by the clock alone", async () => {
    const { host, moveId } = await seedProposal([PROPOSED], "EXPERT");
    signInExpert(host);
    const shown = await grid(host.expertProfileId, "&proposals=1");
    // Raw, so the row's own timestamp stays where it was.
    await prisma.$executeRaw`UPDATE "RescheduleRequest" SET "expiresAt" = now() - interval '1 second' WHERE id = ${moveId}::uuid`;
    expect(
      (await grid(host.expertProfileId, "&proposals=1", shown.etag)).status,
    ).toBe(200);
  });

  it("counts in the change marker the times the answer names, by the answer's own clock", async () => {
    const { host, moveId } = await seedProposal([PROPOSED], "EXPERT");
    const { expiresAt } = await prisma.rescheduleRequest.findUniqueOrThrow({
      where: { id: moveId },
      select: { expiresAt: true },
    });
    const window = { startsAt: futureAt(4, 0), endsAt: futureAt(8, 0) };
    for (const [now, count] of [
      [new Date(expiresAt.getTime() - 1), 1],
      [expiresAt, 0],
    ] as const) {
      const marker = await readAvailabilityGridMarker(
        prisma,
        host.expertProfileId,
        null,
        window,
        { proposalsAt: now },
      );
      expect(marker?.proposedTimeCount).toBe(count);
      expect(
        await readProposedTimes(prisma, host.expertProfileId, window, now),
      ).toHaveLength(count);
    }
  });

  it("costs one statement, however many times are proposed", async () => {
    const one = await seedProposal([PROPOSED], "EXPERT");
    const two = await seedProposal([PROPOSED, SECOND], "EXPERT");
    const countOf = async (host: typeof one.host, extra: string) => {
      signInExpert(host);
      return statementsOf(() => grid(host.expertProfileId, extra));
    };
    const plain = await countOf(one.host, "&includeAppointmentDetails=true");
    for (const { host } of [one, two]) {
      expect(
        await countOf(host, "&includeAppointmentDetails=true&proposals=1"),
      ).toBe(plain + 1);
    }
  });
});
