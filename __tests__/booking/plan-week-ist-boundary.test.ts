/** @vitest-environment node */

/**
 * Plan weeks are cut in the plan's scheduling zone (Asia/Kolkata by default),
 * so a session at 01:30 IST on Sunday or Monday belongs to that IST week, not
 * to the UTC week of the instant.
 */
import { expect, it } from "vitest";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";

const IST = ScheduleCalculationService.DEFAULT_SCHEDULING_TIMEZONE;
// 01:30 IST on Sunday 13 December is 20:00 UTC on Saturday 12 December.
const SUNDAY_0130_IST = new Date("2026-12-12T20:00:00.000Z");
// 01:30 IST on Monday 14 December is 20:00 UTC on Sunday 13 December.
const MONDAY_0130_IST = new Date("2026-12-13T20:00:00.000Z");
// 22:30 IST on Saturday 19 December closes the same IST week.
const SATURDAY_2230_IST = new Date("2026-12-19T17:00:00.000Z");
// 23:30 IST on Saturday 12 December is the week before.
const SATURDAY_2330_IST_BEFORE = new Date("2026-12-12T18:00:00.000Z");

it("defaults plans to Asia/Kolkata", () => {
  expect(IST).toBe("Asia/Kolkata");
});

it.each([
  ["Sunday 01:30 IST", SUNDAY_0130_IST],
  ["Monday 01:30 IST", MONDAY_0130_IST],
])("a %s session starts the IST week that ends on Saturday", (_l, start) => {
  expect(
    ScheduleCalculationService.countWeeks(start, SATURDAY_2230_IST, IST),
  ).toBe(1);
});

it("Saturday 23:30 IST and Sunday 01:30 IST are different IST weeks", () => {
  expect(
    ScheduleCalculationService.countWeeks(
      SATURDAY_2330_IST_BEFORE,
      SUNDAY_0130_IST,
      IST,
    ),
  ).toBe(2);
});
