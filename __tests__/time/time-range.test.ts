/**
 * @vitest-environment node
 */

/**
 * One spelling of a time range for every screen: a clock change or a repeated
 * hour names the zone on both ends, and an end on another day carries its date.
 */
import { describe, expect, it } from "vitest";
import { formatClockTime, formatDateTimeLabel } from "@/lib/time/display";
import { clockTime, timeRange, timeRangeParts } from "@/lib/time/time-range";
import { zoneClock } from "@/lib/time/zone-clock";
import { formatForViewer, zoneSpanLabel } from "@/lib/time/viewer-zone";
import { timeRangeLabel } from "@/lib/scheduling/day-list";

const NY = "America/New_York";
const range = (from: string, to: string, zone: string) =>
  timeRange(new Date(from), new Date(to), zone);

it.each([
  // The four Sunday sessions of a New York class, each one real hour.
  ["2027-10-31T05:30:00Z", "2027-10-31T06:30:00Z", NY, "1:30 – 2:30 AM"],
  [
    "2027-11-07T05:30:00Z",
    "2027-11-07T06:30:00Z",
    NY,
    "1:30 AM EDT – 1:30 AM EST",
  ],
  ["2027-11-14T06:30:00Z", "2027-11-14T07:30:00Z", NY, "1:30 – 2:30 AM"],
  // Inside the repeated hour: the first and the second 1:00 differ in words.
  [
    "2027-11-07T05:00:00Z",
    "2027-11-07T05:30:00Z",
    NY,
    "1:00 AM EDT – 1:30 AM EDT",
  ],
  [
    "2027-11-07T06:00:00Z",
    "2027-11-07T06:30:00Z",
    NY,
    "1:00 AM EST – 1:30 AM EST",
  ],
  // The hour the clocks skip.
  [
    "2027-03-14T06:30:00Z",
    "2027-03-14T07:30:00Z",
    NY,
    "1:30 AM EST – 3:30 AM EDT",
  ],
  // Lord Howe repeats half an hour.
  [
    "2027-04-03T14:45:00Z",
    "2027-04-03T15:15:00Z",
    "Australia/Lord_Howe",
    "1:45 AM GMT+11 – 1:45 AM GMT+10:30",
  ],
  // A viewer whose offset never moves reads the fold session plainly.
  [
    "2027-11-07T05:30:00Z",
    "2027-11-07T06:30:00Z",
    "Asia/Kolkata",
    "11:00 AM – 12:00 PM",
  ],
  // An end on another day, over midnight, on it, and from a Sunday into a new week.
  [
    "2026-12-21T04:30:00Z",
    "2026-12-21T05:30:00Z",
    NY,
    "11:30 PM – 12:30 AM (Mon 21 Dec)",
  ],
  [
    "2026-12-21T04:00:00Z",
    "2026-12-21T05:00:00Z",
    NY,
    "11:00 PM – 12:00 AM (Mon 21 Dec)",
  ],
  [
    "2026-12-21T04:30:00Z",
    "2026-12-21T05:30:00Z",
    "Asia/Tokyo",
    "1:30 – 2:30 PM",
  ],
])("%s to %s in %s reads %s", (from, to, zone, text) => {
  expect(range(from, to, zone)).toBe(text);
});

it("names the zone once when a page asks for it, and never twice", () => {
  const named = (from: string, to: string) =>
    timeRange(new Date(from), new Date(to), NY, { named: true });
  expect(named("2027-10-31T05:30:00Z", "2027-10-31T06:30:00Z")).toBe(
    "1:30 – 2:30 AM EDT",
  );
  expect(named("2026-12-21T04:30:00Z", "2026-12-21T05:30:00Z")).toBe(
    "11:30 PM – 12:30 AM EST (Mon 21 Dec)",
  );
  expect(named("2027-11-07T05:30:00Z", "2027-11-07T06:30:00Z")).toBe(
    "1:30 AM EDT – 1:30 AM EST",
  );
});

it("gives a two-tone line its two halves in full", () => {
  expect(
    timeRangeParts(
      new Date("2027-10-31T05:30:00Z"),
      new Date("2027-10-31T06:30:00Z"),
      NY,
    ),
  ).toEqual({ from: "1:30 AM", to: "2:30 AM" });
});

it("a single time names its zone only in the repeated hour", () => {
  expect(clockTime(new Date("2027-11-07T05:15:00Z"), NY)).toBe("1:15 AM EDT");
  expect(clockTime(new Date("2027-11-07T06:15:00Z"), NY)).toBe("1:15 AM EST");
  expect(clockTime(new Date("2027-11-07T07:15:00Z"), NY)).toBe("2:15 AM");
  // The viewer's own zone is otherwise never named; a date alone never is.
  const viewer = { zone: NY, own: true };
  const second = new Date("2027-11-07T06:30:00Z");
  expect(formatForViewer(second, viewer, "EEE d MMM, h:mm a")).toBe(
    "Sun 7 Nov, 1:30 AM EST",
  );
  expect(formatForViewer(second, viewer, "EEE d MMM")).toBe("Sun 7 Nov");
});

describe("the grid's clock", () => {
  const zone = NY;
  it("tells the two 1:30s of one night apart in a cell and in the tray", () => {
    const first = new Date("2027-11-07T05:30:00Z");
    const second = new Date("2027-11-07T06:30:00Z");
    expect(formatClockTime(first, { zone })).toBe("1:30 am EDT");
    expect(formatDateTimeLabel(second, { zone })).toBe(
      "Sun, 7 Nov, 1:30 am EST",
    );
    expect(
      timeRangeLabel(
        {
          startsAt: second.toISOString(),
          endsAt: "2027-11-07T07:00:00Z",
        },
        zone,
      ),
    ).toBe("1:30 am EST – 2:00 am EST");
    // A clock that always names its zone still names it once.
    expect(zoneClock(zone).time(second)).toBe("1:30 am EST");
  });

  it("is unchanged on every other time", () => {
    expect(formatClockTime(new Date("2027-11-07T07:30:00Z"), { zone })).toBe(
      "2:30 am",
    );
  });
});

it("a list's zone line names both offsets it covers", () => {
  const at = (iso: string) => new Date(iso);
  expect(
    zoneSpanLabel([at("2027-10-31T05:30:00Z"), at("2027-11-21T06:30:00Z")], NY),
  ).toBe("EDT (UTC-04:00) and EST (UTC-05:00)");
  expect(
    zoneSpanLabel([at("2027-11-14T06:30:00Z"), at("2027-11-21T06:30:00Z")], NY),
  ).toBe("EST (UTC-05:00)");
});
