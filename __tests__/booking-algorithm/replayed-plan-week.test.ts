/**
 * A replayed mentorship batch is judged by its plan week, as the first answer
 * was: a full week is whole although the plan has more weeks to place.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { replayPartialCounts } from "@/lib/booking/allocation/idempotency";
import type { PrismaLike } from "@/lib/prisma";
import { autoScheduleOutcome } from "@/lib/scheduling/allocationMessages";

const START = new Date("2031-03-03T04:30:00.000Z");
const session = (day: number) => ({
  startsAt: new Date(START.getTime() + day * 86_400_000),
  endsAt: new Date(START.getTime() + day * 86_400_000 + 3_600_000),
  completionStatus: "SCHEDULED",
  isTentative: false,
  deletedAt: null,
});
/** Two a week for four weeks. */
const db = {
  mentorship: {
    findUnique: async () => ({
      sessionsTotal: 8,
      sessionsRefunded: 0,
      sessionsPerWeek: 2,
      schedulingPeriodStartsAt: START,
      schedulingTimezone: "Asia/Kolkata",
      planEndsAt: new Date("2031-03-30T18:30:00.000Z"),
      mentorshipPlan: {
        totalSessions: 8,
        sessionsPerWeek: 2,
        durationInMonths: 1,
      },
    }),
  },
} as unknown as PrismaLike;
const replayed = (days: number[]) =>
  replayPartialCounts(
    "mentorship",
    "m-1",
    [{ deletedAt: null, occurrences: days.map(session) }],
    db,
  );

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

it.each([
  ["week 1", [1, 3]],
  ["week 2", [1, 3, 8, 10]],
])("reads a full %s as whole", async (_week, days) => {
  expect((await replayed(days)).partial ?? false).toBe(false);
});

it("counts a short week as the first answer did: held sessions plus that week", async () => {
  const counts = await replayed([1, 3, 8]);
  expect(counts).toEqual({
    partial: true,
    placedSessions: 3,
    requiredSessions: 4,
    unplacedSessions: 1,
  });
  // The expert reads the same line whether or not the first answer was lost.
  expect(autoScheduleOutcome("mentorship", counts, 8).description).toContain(
    "3 of 8 sessions now have times.",
  );
});
