/**
 * The allocate-page footer heading is one sentence over the one entitlement
 * counter: which plan week is open ("Week N of W"), what it still takes, the
 * days it runs, and the plan-wide count. Pinned string-level on the extracted pure fn for
 * the four owner scenarios.
 */
import { expect, it } from "vitest";
import {
  mentorshipCycleHeading,
  mentorshipEntitlement,
} from "@/lib/booking/entitlement";

const NOW = new Date("2026-03-02T09:00:00.000Z");
const HOUR = 60 * 60 * 1000;

function rows(spec: Record<string, number>) {
  let i = 0;
  return Object.entries(spec).flatMap(([completionStatus, n]) =>
    Array.from({ length: n }, () => {
      const startsAt = new Date(NOW.getTime() + i++ * 24 * HOUR);
      return {
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        completionStatus,
        isTentative: false,
        deletedAt: null,
      };
    }),
  );
}

function heading(spec: Record<string, number>) {
  return mentorshipCycleHeading(
    mentorshipEntitlement({
      sessionsTotal: 12,
      sessionsRefunded: 0,
      sessionsPerWeek: 4,
      durationInMonths: 3,
      occurrences: rows(spec),
      schedulingPeriodStartsAt: NOW,
      schedulingTimezone: "UTC",
      now: NOW,
    }),
    { zone: "UTC", locale: "en-GB" },
  );
}

it.each([
  [
    "fresh plan",
    {},
    "Week 1 of 14 · pick 4 for 2 Mar – 8 Mar 2026 · 0 of 12 booked",
  ],
  [
    "a placed week opens the next one",
    { SCHEDULED: 4 },
    "Week 2 of 14 · pick 4 for 9 Mar – 15 Mar 2026 · 4 of 12 booked",
  ],
  [
    "a delivered week opens the next one too",
    { COMPLETED: 4 },
    "Week 2 of 14 · pick 4 for 9 Mar – 15 Mar 2026 · 4 of 12 booked",
  ],
  [
    "top-up",
    { SCHEDULED: 2 },
    "Week 1 of 14 · pick 2 for 2 Mar – 8 Mar 2026 · 2 of 12 booked",
  ],
])("%s", (_name, spec, expected) => {
  expect(heading(spec)).toBe(expected);
});

it.each([
  [
    "with this week and the next full, week 3 opens when week 2 starts",
    "2026-03-02T09:00:00.000Z",
    "Week 2 of 14 is set · next opens 9 Mar 2026 · 8 of 12 booked",
  ],
  [
    "in the plan's last week no later week opens",
    "2026-06-01T09:00:00.000Z",
    "Week 14 of 14 is set · 4 of 12 booked",
  ],
])("%s", (_name, nowIso, expected) => {
  const now = new Date(nowIso);
  const days = nowIso.startsWith("2026-06") ? [0] : [0, 7];
  const occurrences = days.flatMap((from) =>
    [0, 1, 2, 3].map((i) => {
      const startsAt = new Date(now.getTime() + ((from + i) * 24 + 1) * HOUR);
      // The plan ends on 2 June: its last week holds the four in one day.
      if (from === 0 && days.length === 1)
        startsAt.setTime(now.getTime() + (i + 1) * HOUR);
      return {
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        completionStatus: "SCHEDULED",
        isTentative: false,
        deletedAt: null,
      };
    }),
  );
  expect(
    mentorshipCycleHeading(
      mentorshipEntitlement({
        sessionsTotal: 12,
        sessionsRefunded: 0,
        sessionsPerWeek: 4,
        durationInMonths: 3,
        occurrences,
        schedulingPeriodStartsAt: NOW,
        schedulingTimezone: "UTC",
        now,
      }),
      { zone: "UTC", locale: "en-GB" },
    ),
  ).toBe(expected);
});
