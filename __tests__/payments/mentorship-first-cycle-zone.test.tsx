/**
 * Checkout cuts the first cycle in the zone the server cuts it in (the
 * feasibility response's `zone`) and prints it in the buyer's, so the start
 * reads as the date they picked.
 */

import { describe, expect, it } from "vitest";
import { firstCycleLines } from "@/app/checkout/plans/adapters/first-cycle-lines";

const plan = { sessionsPerWeek: 2, durationInMonths: 1 };

describe("firstCycleLines", () => {
  it.each([
    // Midnight on 28 Dec in Tokyo is still 27 Dec in India.
    ["Asia/Tokyo", "2026-12-27T15:00:00.000Z", "28 Dec 2026", "3 Jan 2027"],
    [
      "America/New_York",
      "2026-12-28T05:00:00.000Z",
      "28 Dec 2026",
      "3 Jan 2027",
    ],
  ])("reads the picked date in %s", (zone, startIso, first, last) => {
    const lines = firstCycleLines(startIso, plan, "Asia/Kolkata", zone);
    expect(lines.starts).toContain(first);
    expect(lines.cycle).toContain(`${first} → ${last}`);
    expect(`${lines.starts} ${lines.cycle}`).not.toContain("IST");
  });

  it("reads the start and the 7-day cycle with the zone's label", () => {
    // 20:00 UTC on 16 Nov is 01:30 IST on 17 Nov.
    expect(
      firstCycleLines(
        "2026-11-16T20:00:00.000Z",
        plan,
        "Asia/Kolkata",
        "Asia/Kolkata",
      ),
    ).toMatchObject({
      starts: "17 Nov 2026 IST",
      cycle: "17 Nov 2026 → 23 Nov 2026 IST",
    });
  });
});
