/**
 * The availability digest names the schedule a settings page was loaded from:
 * the same hours give the same digest whatever the row order, and a change of
 * schedule type, profile zone or any row gives a different one.
 */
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
