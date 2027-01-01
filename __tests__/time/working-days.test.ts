import { expect, it } from "vitest";

import { workingDaysBefore } from "@/lib/time/working-days";

// 2027-01-01 is a Friday; times are in India (+05:30).
it.each([
  ["Tuesday noon", "2027-01-12T12:00:00+05:30", "2027-01-01T12:00:00+05:30"],
  ["Friday noon", "2027-01-15T12:00:00+05:30", "2027-01-06T12:00:00+05:30"],
  ["a Saturday", "2027-01-16T12:00:00+05:30", "2027-01-07T00:00:00+05:30"],
  ["a Sunday", "2027-01-17T09:00:00+05:30", "2027-01-07T00:00:00+05:30"],
  ["early Monday", "2027-01-18T01:00:00+05:30", "2027-01-07T01:00:00+05:30"],
])("seven working days before %s", (_name, now, before) => {
  expect(workingDaysBefore(new Date(now), 7).toISOString()).toBe(
    new Date(before).toISOString(),
  );
});
