/**
 * Feasibility: can a plan's weekly cadence be delivered from published hours?
 *
 * Worked example used throughout: an expert in Asia/Kolkata publishes Mon, Wed
 * and Fri 18:00–20:00. A 60-minute, 3-a-week mentorship (one a day) fits
 * exactly; a 4-a-week plan can never fit; a 150-minute session fits nowhere.
 */

import { describe, expect, it } from "vitest";
import { planRoomWarning } from "@/schemas/plan-feasibility";
import {
  assessFeasibility,
  hostFeasibilityWarnings,
  mergeSpans,
  planRoom,
  subtractSpans,
  zoneDayBoundaries,
  type TimeSpan,
} from "@/lib/booking/feasibility";

const ZONE = "Asia/Kolkata";
const HOUR = 3_600_000;
// Monday 2026-11-16 00:00 IST.
const MONDAY = Date.parse("2026-11-15T18:30:00Z");

/** 18:00–20:00 IST on the given day offsets from MONDAY, for `weeks` weeks. */
function eveningWindows(dayOffsets: number[], weeks: number): TimeSpan[] {
  const spans: TimeSpan[] = [];
  for (let week = 0; week < weeks; week += 1) {
    for (const offset of dayOffsets) {
      const day = MONDAY + (week * 7 + offset) * 24 * HOUR;
      spans.push({ startMs: day + 18 * HOUR, endMs: day + 20 * HOUR });
    }
  }
  return spans;
}

const base = {
  zone: ZONE,
  sessionMinutes: 60,
  sessionsPerWeek: 3,
  perDayCap: 1,
  notBeforeMs: MONDAY,
  weeks: 4,
  busy: [] as TimeSpan[],
};

describe("span arithmetic", () => {
  it("merges touching and overlapping spans", () => {
    expect(
      mergeSpans([
        { startMs: 5, endMs: 8 },
        { startMs: 0, endMs: 5 },
        { startMs: 7, endMs: 10 },
      ]),
    ).toEqual([{ startMs: 0, endMs: 10 }]);
  });

  it("subtracts held time from free time", () => {
    expect(
      subtractSpans(
        [{ startMs: 0, endMs: 10 }],
        [
          { startMs: 2, endMs: 3 },
          { startMs: 8, endMs: 12 },
        ],
      ),
    ).toEqual([
      { startMs: 0, endMs: 2 },
      { startMs: 3, endMs: 8 },
    ]);
  });

  it("cuts days on the zone's midnights", () => {
    const days = zoneDayBoundaries(MONDAY + 5 * HOUR, ZONE, 2);
    expect(days).toEqual([MONDAY, MONDAY + 24 * HOUR, MONDAY + 48 * HOUR]);
  });
});

describe("assessFeasibility", () => {
  it("passes a cadence the published hours hold exactly, but flags no headroom", () => {
    const report = assessFeasibility({
      ...base,
      windows: eveningWindows([0, 2, 4], 4),
    });
    expect(report.weeks.map((w) => w.placeable)).toEqual([3, 3, 3, 3]);
    // 3 of 3 is deliverable but brittle: one busy evening leaves a week short.
    expect(report.verdict).toBe("tight");
    expect(report.reasons.map((r) => r.code)).toEqual(["LOW_HEADROOM"]);
  });

  it("is ok with headroom", () => {
    const report = assessFeasibility({
      ...base,
      windows: eveningWindows([0, 1, 2, 3, 4], 4),
    });
    expect(report.verdict).toBe("ok");
    expect(report.reasons).toEqual([]);
  });

  it("refuses more sessions a week than open days times the daily cap", () => {
    const report = assessFeasibility({
      ...base,
      sessionsPerWeek: 4,
      windows: eveningWindows([0, 2, 4], 4),
    });
    expect(report.verdict).toBe("impossible");
    expect(report.reasons[0].code).toBe("TOO_FEW_OPEN_HOURS");
    expect(report.bestWeekPublishedSessions).toBe(3);
  });

  it("refuses a session longer than every published window", () => {
    const report = assessFeasibility({
      ...base,
      sessionMinutes: 150,
      windows: eveningWindows([0, 2, 4], 4),
    });
    expect(report.verdict).toBe("impossible");
    expect(report.reasons[0].code).toBe("SESSION_LONGER_THAN_WINDOWS");
    expect(report.longestWindowMinutes).toBe(120);
  });

  it("counts a session that runs past midnight on the day it starts", () => {
    // Open 23:00 to 01:00 on three nights a week; each session is the full two hours.
    const windows: TimeSpan[] = [];
    for (let week = 0; week < 4; week += 1) {
      for (const offset of [0, 2, 4]) {
        const day = MONDAY + (week * 7 + offset) * 24 * HOUR;
        windows.push({ startMs: day + 23 * HOUR, endMs: day + 25 * HOUR });
      }
    }
    const report = assessFeasibility({ ...base, sessionMinutes: 120, windows });
    expect(report.verdict).not.toBe("impossible");
    expect(report.weeks.map((w) => w.publishedCapacity)).toEqual([3, 3, 3, 3]);
  });

  it("leaves out a session that would end after its week, which the allocator never places", () => {
    // Open 23:30 to 00:30 every night: the seventh night's hour ends in the next week.
    const windows = Array.from({ length: 7 }, (_, day) => ({
      startMs: MONDAY + (day * 24 + 23.5) * HOUR,
      endMs: MONDAY + (day * 24 + 24.5) * HOUR,
    }));
    const report = assessFeasibility({
      ...base,
      sessionsPerWeek: 7,
      weeks: 1,
      windows,
    });
    expect(report.weeks[0].placeable).toBe(6);
  });

  it("never counts two sessions that would overlap across midnight", () => {
    // 23:00 to 02:30 holds one two-hour session, not one per calendar day.
    const report = assessFeasibility({
      ...base,
      sessionMinutes: 120,
      sessionsPerWeek: 1,
      weeks: 1,
      windows: [{ startMs: MONDAY + 23 * HOUR, endMs: MONDAY + 26.5 * HOUR }],
    });
    expect(report.bestWeekPublishedSessions).toBe(1);
  });

  it("refuses an expert with no published hours", () => {
    const report = assessFeasibility({ ...base, windows: [] });
    expect(report.verdict).toBe("impossible");
    expect(report.reasons[0].code).toBe("NO_AVAILABILITY");
  });

  it("counts existing bookings and reports the short weeks", () => {
    // Week 1's Monday and Wednesday evenings are fully booked.
    const busy = [0, 2].map((offset) => {
      const day = MONDAY + offset * 24 * HOUR;
      return { startMs: day + 18 * HOUR, endMs: day + 20 * HOUR };
    });
    const report = assessFeasibility({
      ...base,
      busy,
      windows: eveningWindows([0, 1, 2, 3, 4], 4),
    });
    expect(report.weeks[0]).toMatchObject({
      publishedCapacity: 3,
      placeable: 3,
    });
    const tighter = assessFeasibility({
      ...base,
      busy,
      windows: eveningWindows([0, 2, 4], 4),
    });
    expect(tighter.weeks[0].placeable).toBe(1);
    expect(tighter.reasons.map((r) => r.code)).toContain("WEEKS_SHORT");
    expect(planRoom(tighter, 3)).toEqual({ fits: 10, needed: 12, weeks: 4 });
  });

  it("counts a week the expert has not opened yet as sessions without a time", () => {
    const report = assessFeasibility({
      ...base,
      weeks: 4,
      windows: eveningWindows([0, 2, 4], 1),
    });
    expect(report.weeks.map((w) => w.placeable)).toEqual([3, 0, 0, 0]);
    expect(planRoom(report, 3)).toEqual({ fits: 3, needed: 12, weeks: 4 });
  });

  it("skips time before the lead-time floor", () => {
    // It is Monday 19:30 IST: Monday's 18:00 and 19:00 starts have passed.
    const report = assessFeasibility({
      ...base,
      notBeforeMs: MONDAY + 19.5 * HOUR,
      windows: eveningWindows([0, 2, 4], 4),
    });
    expect(report.weeks[0].placeable).toBe(2);
  });

  it("lets a class place two sessions a day", () => {
    const report = assessFeasibility({
      ...base,
      perDayCap: 2,
      sessionsPerWeek: 6,
      windows: eveningWindows([0, 2, 4], 4),
    });
    expect(report.weeks[0].placeable).toBe(6);
  });

  it("aligns odd window edges to the half-hour lattice", () => {
    // 18:10–19:40 holds one 60-minute session (18:30–19:30), not one and a half.
    const day = MONDAY;
    const report = assessFeasibility({
      ...base,
      sessionsPerWeek: 1,
      weeks: 1,
      windows: [
        {
          startMs: day + 18 * HOUR + 10 * 60_000,
          endMs: day + 19 * HOUR + 40 * 60_000,
        },
      ],
    });
    expect(report.weeks[0].placeable).toBe(1);
    expect(report.longestWindowMinutes).toBe(60);
  });
});

describe("hostFeasibilityWarnings", () => {
  it("says how many sessions can't fit and what happens to them", () => {
    const busy = [0, 2].map((offset) => {
      const day = MONDAY + offset * 24 * HOUR;
      return { startMs: day + 18 * HOUR, endMs: day + 20 * HOUR };
    });
    const report = assessFeasibility({
      ...base,
      busy,
      windows: eveningWindows([0, 2, 4], 4),
    });
    expect(hostFeasibilityWarnings(report, 3, 12)).toEqual([
      "2 sessions of this plan can't fit in your open hours in the next 4 weeks. Open more hours, or sessions that never get a time are refunded to the client when the plan ends.",
    ]);
  });

  it("counts the plan's own sessions as filling its week, not as other bookings", () => {
    const start = MONDAY + 18 * HOUR;
    const report = assessFeasibility({
      ...base,
      busy: [{ startMs: start, endMs: start + 2 * HOUR }],
      ownSessionStarts: [start],
      windows: eveningWindows([0, 2, 4], 4),
    });
    // One of 36 is placed: every week must take three, the placed one included.
    expect(hostFeasibilityWarnings(report, 3, 35)).toEqual([]);
  });

  it("is silent when every week fits", () => {
    const report = assessFeasibility({
      ...base,
      windows: eveningWindows([0, 1, 2, 3, 4], 4),
    });
    expect(hostFeasibilityWarnings(report, 3, 12)).toEqual([]);
  });

  it("is silent when the sessions left fit, though a later week has no room", () => {
    // Two weeks shown, two a week, all the open hours in the first: the last two sessions fit there.
    const report = assessFeasibility({
      ...base,
      sessionsPerWeek: 2,
      weeks: 2,
      windows: eveningWindows([0, 2], 1),
    });
    expect(hostFeasibilityWarnings(report, 2, 2)).toEqual([]);
    expect(hostFeasibilityWarnings(report, 2, 4)[0]).toMatch(/^2 sessions/);
  });

  it("is silent when the weekly number is impossible but what is left fits", () => {
    const report = assessFeasibility({
      ...base,
      sessionsPerWeek: 5,
      windows: eveningWindows([0, 2, 4], 4),
    });
    expect(report.verdict).toBe("impossible");
    expect(hostFeasibilityWarnings(report, 5, 1)).toEqual([]);
    expect(hostFeasibilityWarnings(report, 5, 0)).toEqual([]);
    expect(hostFeasibilityWarnings(report, 5, 20)).toHaveLength(2);
  });

  it("does not count open hours after the plan ends", () => {
    const report = assessFeasibility({
      ...base,
      sessionsPerWeek: 2,
      weeks: 1,
      windows: eveningWindows([4, 5], 1),
      planEndsMs: MONDAY + 3 * 24 * HOUR,
    });
    expect(hostFeasibilityWarnings(report, 2, 2)[0]).toMatch(/^2 sessions/);
  });

  it("names only what the shown weeks miss of a long plan", () => {
    const report = assessFeasibility({
      ...base,
      sessionsPerWeek: 3,
      windows: eveningWindows([0, 2, 4], 3),
    });
    expect(hostFeasibilityWarnings(report, 3, 40)[0]).toMatch(/^3 sessions/);
  });
});

describe("the warning a buyer reads before paying", () => {
  const sold = { totalSessions: 12, sessionMinutes: 60, buyerPays: true };

  it("says how many sessions fit, what is paid and what comes back", () => {
    expect(planRoomWarning({ fits: 6, needed: 12, weeks: 4 }, sold)).toBe(
      "Only 6 of your 12 sessions in the first 4 weeks can get a time right now. You pay for all 12 today. If no session gets a time within 48 hours, you get a full refund. If some do, the rest is refunded when the plan ends.",
    );
    expect(planRoomWarning({ fits: 0, needed: 12, weeks: 4 }, sold)).toMatch(
      /^None of your 12 sessions in the first 4 weeks can get a time right now\./,
    );
    expect(
      planRoomWarning({ fits: 12, needed: 12, weeks: 4 }, sold),
    ).toBeNull();
  });

  it("names the whole plan as what is paid when it runs past the counted weeks", () => {
    expect(
      planRoomWarning(
        { fits: 6, needed: 12, weeks: 4 },
        { ...sold, totalSessions: 36 },
      ),
    ).toContain("You pay for all 36 sessions of the plan today.");
  });

  it("leaves the money out when the buyer pays nothing", () => {
    expect(
      planRoomWarning(
        { fits: 6, needed: 12, weeks: 4 },
        { ...sold, buyerPays: false },
      ),
    ).toBe(
      "Only 6 of your 12 sessions in the first 4 weeks can get a time right now.",
    );
  });

  it("names the block a longer session needs, and one session as one", () => {
    expect(
      planRoomWarning(
        { fits: 0, needed: 1, weeks: 1 },
        { totalSessions: 1, sessionMinutes: 90, buyerPays: true },
      ),
    ).toBe(
      "Your session in the first week can't get a time right now. Each session needs a free 1.5-hour block. You pay for it today. If no session gets a time within 48 hours, you get a full refund.",
    );
  });
});
