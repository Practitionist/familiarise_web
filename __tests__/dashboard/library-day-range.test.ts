/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";

import { sessionDayRange } from "@/lib/library/day-range";
import { parseLibraryQuery } from "@/lib/library/library-query";

const query = (qs: string, zone: string) => {
  const sp = new URLSearchParams(qs);
  return parseLibraryQuery((key) => sp.get(key), zone);
};

describe("the Library's from and to days", () => {
  it("are the viewer's own days, from midnight to midnight", () => {
    expect(
      sessionDayRange(query("from=2026-11-03&to=2026-11-03", "Asia/Kolkata")),
    ).toEqual({
      gte: new Date("2026-11-02T18:30:00.000Z"),
      lt: new Date("2026-11-03T18:30:00.000Z"),
    });
  });

  it("follow a 23-hour day", () => {
    expect(
      sessionDayRange(
        query("from=2026-03-08&to=2026-03-08", "America/New_York"),
      ),
    ).toEqual({
      gte: new Date("2026-03-08T05:00:00.000Z"),
      lt: new Date("2026-03-09T04:00:00.000Z"),
    });
  });

  it("may be open at one end, and are absent without a date", () => {
    expect(sessionDayRange(query("from=2026-11-03", "UTC"))).toEqual({
      gte: new Date("2026-11-03T00:00:00.000Z"),
    });
    expect(sessionDayRange(query("", "UTC"))).toBeNull();
  });
});
