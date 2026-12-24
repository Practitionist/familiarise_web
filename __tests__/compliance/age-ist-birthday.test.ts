/** @vitest-environment node */

/**
 * A person turns 18 on their birthday in India: from 00:00 IST, while it is
 * still the day before in UTC. The date of birth is a calendar day at UTC midnight.
 */
import { afterEach, expect, it, vi } from "vitest";
import { DateOfBirthSchema, ageInYears, isAdult } from "@/lib/compliance/age";

const DOB = new Date("2008-12-08T00:00:00.000Z");
const IST_0030_ON_THE_BIRTHDAY = new Date("2026-12-07T19:00:00.000Z");
const IST_2330_THE_DAY_BEFORE = new Date("2026-12-07T18:00:00.000Z");

afterEach(() => vi.useRealTimers());

it("counts the 18th birthday from 00:00 IST", () => {
  expect(ageInYears(DOB, IST_0030_ON_THE_BIRTHDAY)).toBe(18);
  expect(isAdult(DOB, IST_0030_ON_THE_BIRTHDAY)).toBe(true);
  expect(isAdult(DOB, IST_2330_THE_DAY_BEFORE)).toBe(false);
});

it("accepts the date of birth at the onboarding boundary in its first IST hours", () => {
  vi.useFakeTimers({ now: IST_0030_ON_THE_BIRTHDAY });
  expect(DateOfBirthSchema.safeParse("2008-12-08").success).toBe(true);
});
