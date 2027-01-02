/**
 * An extended session keeps its booked end on its row and its extra 15 minutes
 * on its room, on real Postgres: every reader that refuses an overlap counts
 * those minutes for both people, and a session starting after them is free.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { findLearnerClashes } from "../../../lib/payments/checkout/occupancy-validate";
import { assertExpertAvailableForWindows } from "../../../lib/collaborators/availability";
import { findAvailableSlots } from "../../../lib/booking/allocation/search/find-available-slots";
import { GET as readGrid } from "../../../app/api/scheduling/availability-with-allocation/[expertId]/route";
import { ScheduleValidationService } from "../../../utils/scheduling-engine/ScheduleValidationService";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";
import { publishEveryHour } from "./harness-host";

const HALF_HOUR_MS = HOUR_MS / 2;

/** A confirmed 10:00 to 11:00 session, its room extended to 11:15 or not. */
async function seedSession(extendedSeconds: number) {
  const host = await seedHost();
  const learner = await seedLearner();
  const startsAt = futureAt(4, 10);
  const endsAt = new Date(startsAt.getTime() + HOUR_MS);
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt, endsAt },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  await prisma.meeting.create({
    data: {
      appointmentOccurrenceId: booking.occurrenceId,
      streamCallId: `occurrence-${randomUUID()}`,
      extendedSeconds,
      extensionsUsed: extendedSeconds > 0 ? 1 : 0,
    },
  });
  return { host, learner, endsAt };
}

/** Whether each reader finds the half hour from `startsAt` taken. */
async function takenAt(
  { host, learner }: Awaited<ReturnType<typeof seedSession>>,
  startsAt: Date,
) {
  const window = {
    startsAt,
    endsAt: new Date(startsAt.getTime() + HALF_HOUR_MS),
  };
  const engine = new ScheduleValidationService(prisma);
  const other = await seedHost();
  return {
    learnerAtCheckout:
      (
        await findLearnerClashes(prisma, {
          userId: learner.userId,
          windows: [window],
          selfHoldAppointmentIds: [],
        })
      ).length > 0,
    learnerInTheEngine: !(
      await engine.revalidateConflicts(
        [startsAt],
        other.userId,
        undefined,
        learner.userId,
        undefined,
        other.expertProfileId,
      )
    ).isValid,
    expert: await assertExpertAvailableForWindows(prisma, {
      expertProfileId: host.expertProfileId,
      expertUserId: host.userId,
      windows: [window],
    }).then(
      () => false,
      () => true,
    ),
  };
}

const ALL = (taken: boolean) => ({
  learnerAtCheckout: taken,
  learnerInTheEngine: taken,
  expert: taken,
});

describe("the minutes after a session's booked end", () => {
  it("are taken for both people while the room is extended, and free after it", async () => {
    const extended = await seedSession(900);
    expect(await takenAt(extended, extended.endsAt)).toEqual(ALL(true));
    expect(
      await takenAt(
        extended,
        new Date(extended.endsAt.getTime() + HALF_HOUR_MS),
      ),
    ).toEqual(ALL(false));
  });

  it("are free after a session nobody extended", async () => {
    const plain = await seedSession(0);
    expect(await takenAt(plain, plain.endsAt)).toEqual(ALL(false));
  });
});

describe("what is offered after a session's booked end", () => {
  const midnightBefore = (at: Date) => {
    const day = new Date(at);
    day.setUTCHours(0, 0, 0, 0);
    return day;
  };
  /** The expert's public grid for the day from `day` on: each cell's status, and its tag. */
  async function gridFrom(expertProfileId: string, day: Date) {
    const query = `startDateInUtc=${day.toISOString()}&endDateInUtc=${new Date(day.getTime() + 24 * HOUR_MS).toISOString()}&timezone=UTC`;
    const res = await readGrid(
      new NextRequest(
        `https://x.test/api/scheduling/availability-with-allocation/${expertProfileId}?${query}`,
      ),
      { params: Promise.resolve({ expertId: expertProfileId }) },
    );
    const body: {
      data: Record<string, { startsAt: string; bookingStatus: string }[]>;
    } = await res.json();
    const cells = Object.values(body.data).flat();
    return {
      etag: res.headers.get("ETag"),
      statusAt: (start: Date) =>
        cells.find((cell) => cell.startsAt === start.toISOString())
          ?.bookingStatus,
    };
  }

  it.each([
    ["the day's midnight", midnightBefore],
    ["the session's booked end", (endsAt: Date) => endsAt],
  ])(
    "a grid that starts at %s paints the extra minutes taken, and a page already open asks again",
    async (_from, startOf) => {
      const { host, endsAt } = await seedSession(0);
      await publishEveryHour(host);
      const day = startOf(endsAt);
      const before = await gridFrom(host.expertProfileId, day);
      expect(before.statusAt(endsAt)).toBe("available");

      await prisma.meeting.updateMany({
        where: {
          occurrence: { expertProfileId: host.expertProfileId },
        },
        data: { extendedSeconds: 900, extensionsUsed: 1 },
      });
      const after = await gridFrom(host.expertProfileId, day);
      expect(after.statusAt(endsAt)).toBe("partially-booked");
      expect(after.statusAt(new Date(endsAt.getTime() + HALF_HOUR_MS))).toBe(
        "available",
      );
      expect(after.etag).not.toBe(before.etag);
    },
  );

  it.each(["the expert's", "the learner's"])(
    "auto-schedule passes over the extra minutes of %s session",
    async (whose) => {
      const { host, learner, endsAt } = await seedSession(900);
      const expert = whose === "the expert's" ? host : await seedHost();
      const starts = await findAvailableSlots(
        prisma,
        {
          userId: expert.userId,
          scheduleType: "CUSTOM",
          availabilityWindowsWeekly: [],
          availabilityWindowsCustom: [
            {
              id: randomUUID(),
              startsAt: endsAt,
              endsAt: new Date(endsAt.getTime() + HOUR_MS),
            },
          ],
        },
        1,
        1,
        "consultation",
        { totalSessions: 1, sessionDurationInHours: 0.5 },
        [],
        [],
        learner.userId,
        expert.expertProfileId,
      );
      expect(starts).toEqual([new Date(endsAt.getTime() + HALF_HOUR_MS)]);
    },
  );
});
