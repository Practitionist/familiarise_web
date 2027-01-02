/**
 * @vitest-environment node
 */

/**
 * Where a plan being sold starts and how many of its first weeks' sessions fit. Worked example: an expert in
 * Asia/Kolkata opens one hour a day, and sells five sessions a week for four weeks (20 in all) on 1 January.
 */
import { describe, expect, it } from "vitest";
import { zoneDayBoundaries } from "@/lib/booking/feasibility";
import { judgePlanStart } from "@/lib/booking/plan-start";
import type { Tx } from "@/lib/prisma";

const ZONE = "Asia/Kolkata";
const HOUR = 3_600_000;
/** 1 January 2027, 09:00 in India. */
const NOW = new Date("2027-01-01T03:30:00Z");
/** `january(8)` is India's midnight of 8 January; days past 31 run on into February. */
const days = zoneDayBoundaries(NOW.getTime(), ZONE, 140);
const january = (day: number) => days[day - 1];
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const FIVE_A_WEEK = {
  sessionsPerWeek: 5,
  sessionDurationInHours: 1,
  durationInMonths: 1,
  durationInWeeks: 4 as number | null,
};

/** The expert's open days of January (an hour from `hour`), and the plans they sold. */
async function judge(
  openDays: number[],
  over: {
    startMs?: number;
    isRenewal?: boolean;
    now?: Date;
    hour?: number;
    plan?: Partial<typeof FIVE_A_WEEK>;
    held?: object[];
  } = {},
) {
  const reads = { hours: 0 };
  const db = {
    expertProfile: {
      findUnique: async () => {
        reads.hours += 1;
        return {
          userId: "expert",
          scheduleType: "CUSTOM",
          availabilityWindowsWeekly: [],
          availabilityWindowsCustom: openDays.map((day) => {
            const startMs = january(day) + (over.hour ?? 18) * HOUR;
            return {
              startsAt: new Date(startMs),
              endsAt: new Date(startMs + HOUR),
            };
          }),
        };
      },
    },
    appointmentOccurrence: { findMany: async () => [] },
    mentorship: { findMany: async () => over.held ?? [] },
  } as unknown as Tx;
  const { movedToMs, noFreeTime, room } = await judgePlanStart(
    db,
    {
      expertProfileId: "cp-1",
      zone: ZONE,
      plan: { ...FIVE_A_WEEK, ...over.plan },
      startMs: over.startMs ?? NOW.getTime(),
      excludeMentorshipIds: [],
      isRenewal: over.isRenewal ?? false,
    },
    over.now ?? NOW,
  );
  return {
    day: movedToMs === null ? null : days.indexOf(movedToMs) + 1,
    noFreeTime,
    fits: room.fits,
    needed: room.needed,
    reads: reads.hours,
  };
}

describe("a first week with no free time", () => {
  it("starts the plan on 8 January when the expert is full until then, and counts from that day", async () => {
    expect(await judge(range(8, 60))).toEqual({
      day: 8,
      noFreeTime: null,
      fits: 20,
      needed: 20,
      reads: 2,
    });
  });

  it("starts in the first plan week with any time, not on the first free day", async () => {
    // Free from 11 January: the week of 8 to 14 January holds four of its five sessions.
    expect(await judge(range(11, 60))).toMatchObject({ day: 8, fits: 19 });
  });

  it("finds a week far past a short plan's own weeks, within 90 days", async () => {
    const plan = { durationInWeeks: 2 };
    expect(await judge(range(78, 91), { plan })).toMatchObject({
      day: 78,
      fits: 10,
      needed: 10,
    });
    // 1 April is the 91st day, still a start a buyer may pick; the week after it is not.
    expect(await judge(range(92, 98), { plan })).toMatchObject({
      day: null,
      noFreeTime: "AT_ALL",
      fits: 0,
    });
  });

  it("passes over a week whose only time another sold plan still needs", async () => {
    // A one-session plan sold for 8 to 14 January needs that week's one free hour.
    const held = [
      {
        schedulingPeriodStartsAt: new Date(january(8)),
        schedulingTimezone: ZONE,
        planEndsAt: new Date(january(15)),
        sessionsTotal: 1,
        sessionsPerWeek: 1,
        sessionMinutes: 60,
        sessionsRefunded: 0,
        mentorshipPlan: {
          totalSessions: 1,
          sessionsPerWeek: 1,
          durationInMonths: 1,
          sessionDurationInHours: 1,
        },
        appointment: { occurrences: [] },
      },
    ];
    expect(await judge([10, ...range(15, 60)], { held })).toMatchObject({
      day: 15,
    });
    expect(await judge([10, ...range(15, 60)])).toMatchObject({ day: 8 });
  });

  it("finds no start when the only time is before the one picked, or past the 90 days", async () => {
    const day90 = { startMs: january(90) };
    // Started on day 90, the next week with time is past the 90 days: nothing could be placed in 48 hours.
    expect(await judge(range(97, 120), day90)).toMatchObject({
      day: null,
      noFreeTime: "AT_ALL",
    });
    expect(await judge(range(2, 20), day90)).toMatchObject({
      day: null,
      noFreeTime: "FROM_START",
    });
    expect(await judge([])).toMatchObject({ noFreeTime: "AT_ALL", fits: 0 });
  });
});

describe("free time after the 90th day", () => {
  // Day 1 is 1 January, so the 90th day after it is `january(91)`.
  const none = { day: null, noFreeTime: "AT_ALL", fits: 0 };

  it("neither sells the start asked for nor chooses a later one, up to the last minute of the 90th day", async () => {
    for (const startMs of [january(90), january(85), NOW.getTime()]) {
      expect(await judge([92], { startMs })).toMatchObject(none);
    }
    // The 90th day itself counts, and so does its last hour, 23:00 to midnight in India.
    expect(await judge([91], { startMs: january(90), hour: 23 })).toMatchObject(
      { day: null, noFreeTime: null, fits: 1 },
    );
    expect(await judge([91])).toMatchObject({ day: 85, noFreeTime: null });
  });

  it("is measured on the expert's calendar, not on UTC's", async () => {
    // 20:00 UTC on 1 January is already 2 January in India, so the 90th day is one later.
    const now = new Date("2027-01-01T20:00:00Z");
    expect(await judge([92], { startMs: january(90), now })).toMatchObject({
      noFreeTime: null,
      fits: 1,
    });
    expect(await judge([93], { startMs: january(90), now })).toMatchObject(
      none,
    );
  });

  it("still counts towards what fits once there is time before it", async () => {
    // One free day by day 90 makes the start; the weeks after it fill the count.
    expect(await judge(range(91, 120), { startMs: january(90) })).toMatchObject(
      { day: null, noFreeTime: null, fits: 20 },
    );
  });

  it("is enough for a renewal, which starts when the plan it renews ends", async () => {
    const isRenewal = true;
    expect(
      await judge(range(121, 135), { startMs: january(120), isRenewal }),
    ).toMatchObject({ day: null, noFreeTime: null, fits: 12 });
    expect(
      await judge([130], { startMs: january(120), isRenewal }),
    ).toMatchObject({ day: null, noFreeTime: "AT_ALL" });
  });
});

it("a partly free first week keeps the start, and every later week counts, since it opens by date", async () => {
  expect(await judge([3, 5, ...range(15, 28)])).toEqual({
    day: null,
    noFreeTime: null,
    fits: 12,
    needed: 20,
    reads: 1,
  });
});

it("counts no session that would end after the plan does", async () => {
  // Open 23:30 to 00:30 every night: on each week's last night the hour ends in the next week or past the plan.
  const sevenAWeek = { sessionsPerWeek: 7, durationInWeeks: 1 };
  expect(
    await judge(range(1, 40), { hour: 23.5, plan: sevenAWeek }),
  ).toMatchObject({ day: null, fits: 6, needed: 7 });
});
