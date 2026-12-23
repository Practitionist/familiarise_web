/**
 * A stored profile zone that is no zone falls back to the device's on every
 * page that takes it raw from the session, from the first render on. The
 * writers of the field refuse such a value.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import { renderHook } from "@testing-library/react";

import { calendarDayOf } from "@/lib/time/grid-zone";
import { useDisplayZone, type DisplayZone } from "@/lib/time/use-display-zone";
import { timeRange } from "@/lib/time/time-range";
import { formatScheduledAt } from "@/app/meetings/[id]/session-info";
import { describeViewerZone } from "@/lib/time/viewer-zone";
import { NotificationPreferenceUpdateSchema } from "@/schemas/user";
import { OnboardingBaseSchema, OrgOnboardingSchema } from "@/utils/onboarding";

const START = new Date("2027-11-07T05:30:00Z");
const END = new Date("2027-11-07T06:30:00Z");

beforeEach(() => {
  const real = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi
    .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
    .mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...real.call(this), timeZone: "Asia/Kolkata" };
    });
});
afterEach(() => vi.restoreAllMocks());

it.each(["Mars/Base", "", null])("a stored %j never crashes a page", (zone) => {
  const drawn: DisplayZone[] = [];
  const { result } = renderHook(() => {
    const display = useDisplayZone(zone);
    drawn.push(display);
    // What the pages do with it on every render, the one before the device zone is read included.
    calendarDayOf(START, display.zone);
    return timeRange(START, END, display.zone);
  });
  expect(drawn[0].zone).toBe("UTC");
  expect(result.current).toBe("11:00 AM – 12:00 PM");
  expect(describeViewerZone({ userTimezone: zone })).toEqual({
    zone: "UTC",
    own: false,
  });
});

it.each([
  ["onboarding", OnboardingBaseSchema.shape.timezone],
  ["organisation onboarding", OrgOnboardingSchema.shape.timezone],
  ["quiet hours", NotificationPreferenceUpdateSchema.shape.quietHoursTimezone],
])("%s stores a real zone only", (_door, schema) => {
  expect(schema.safeParse("Asia/Kolkata").success).toBe(true);
  expect(schema.safeParse(undefined).success).toBe(true);
  expect(schema.safeParse("Mars/Base").success).toBe(false);
  expect(schema.safeParse("+05:30").success).toBe(false);
});

it("the meeting lobby reads a bad stored zone in the browser's", () => {
  expect(formatScheduledAt(START, "Mars/Base")).toContain("11:00 AM IST");
});
