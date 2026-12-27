/**
 * The availability digest names the schedule a settings page was loaded from:
 * the same hours give the same digest whatever the row order, and a change of
 * schedule type, profile zone or any row gives a different one.
 */
import { expect, it } from "vitest";
import {
  availabilityDigest,
  type AvailabilityDigestInput,
} from "@/lib/scheduling/availability-digest";

const weekly = (start: number, end: number, timezone = "Asia/Kolkata") => ({
  timezone,
  localStartDay: "TUESDAY" as const,
  localStartMinutes: start,
  localEndDay: "TUESDAY" as const,
  localEndMinutes: end,
});

const base: AvailabilityDigestInput = {
  scheduleType: "WEEKLY",
  profileZone: "Asia/Kolkata",
  weeklyRows: [weekly(600, 720), weekly(1080, 1200)],
  customRows: [
    {
      startsAt: new Date("2026-12-10T04:30:00.000Z"),
      endsAt: new Date("2026-12-10T06:30:00.000Z"),
    },
  ],
};

it("is stable under row order", () => {
  expect(
    availabilityDigest({
      ...base,
      weeklyRows: [...base.weeklyRows].reverse(),
    }),
  ).toBe(availabilityDigest(base));
});

it("is the same for non-ASCII and mixed-case values in either order", () => {
  const rows = [
    weekly(600, 720, "America/Argentina/ComodRivadavia"),
    weekly(600, 720, "america/Bogotá"),
    weekly(600, 720, "Europe/Zürich"),
    weekly(600, 720, "Etc/GMT+1"),
  ];
  const input = { ...base, profileZone: "Asia/Ho_Chi_Minh", weeklyRows: rows };
  expect(
    availabilityDigest({ ...input, weeklyRows: [...rows].reverse() }),
  ).toBe(availabilityDigest(input));
  expect(
    availabilityDigest({
      ...input,
      weeklyRows: [rows[2], rows[0], rows[3], rows[1]],
    }),
  ).toBe(availabilityDigest(input));
});

it.each<[string, Partial<AvailabilityDigestInput>]>([
  ["the schedule type", { scheduleType: "CUSTOM" }],
  ["the profile zone", { profileZone: "Europe/London" }],
  ["a removed weekly row", { weeklyRows: [weekly(600, 720)] }],
  [
    "a weekly row's zone",
    { weeklyRows: [weekly(600, 720), weekly(1080, 1200, "Europe/London")] },
  ],
  ["a custom row", { customRows: [] }],
])("changes with %s", (_what, change) => {
  expect(availabilityDigest({ ...base, ...change })).not.toBe(
    availabilityDigest(base),
  );
});
