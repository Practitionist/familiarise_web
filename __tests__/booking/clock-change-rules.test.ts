/**
 * @jest-environment node
 */

/**
 * Local wall times on a clock-change day: a skipped time moves forward by the
 * gap, a repeated time means its first occurrence, and every host reads the
 * same instant. Jest cannot change its own host zone, so the host check runs
 * the same probe in child processes with TZ set.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { formatInTimeZone } from "date-fns-tz";

import { projectPattern, seriesStartsFrom } from "@/lib/booking/class-pattern";

const TSX = join(process.cwd(), "node_modules/.bin/tsx");
const HOSTS = ["UTC", "America/Los_Angeles", "Asia/Kolkata"] as const;

/** Every instant the rules below pin, computed in one process. */
const PROBE = `
  import { projectPattern, seriesStartsFrom } from "./lib/booking/class-pattern";
  import { dayStartInstant } from "./lib/time/grid-zone";
  const sundays = (startDate: string, startMinutes: number, zone: string) =>
    projectPattern({ startDate, rows: [{ weekday: 0, startMinutes }], zone }, 2)
      .map((d) => d.toISOString());
  console.log(JSON.stringify({
    havanaDayStart: dayStartInstant(new Date(2026, 10, 1, 12), "America/Havana").toISOString(),
    newYorkGap: sundays("2026-03-08", 150, "America/New_York"),
    londonOverlap: sundays("2026-10-25", 90, "Europe/London"),
    londonPicked: ["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"].map((first) =>
      seriesStartsFrom(new Date(first), 1, 2, "Europe/London").map((d) => d.toISOString()),
    ),
  }));
`;

const EXPECTED = {
  // Havana repeats 00:00–01:00 on Sun 1 Nov 2026; the day starts at the first midnight (CDT).
  havanaDayStart: "2026-11-01T04:00:00.000Z",
  // 02:30 does not exist in New York on Sun 8 Mar 2026: 03:30 EDT, then 02:30 EDT a week on.
  newYorkGap: ["2026-03-08T07:30:00.000Z", "2026-03-15T06:30:00.000Z"],
  // 01:30 happens twice in London on Sun 25 Oct 2026: the first (BST), then 01:30 GMT.
  londonOverlap: ["2026-10-25T00:30:00.000Z", "2026-11-01T01:30:00.000Z"],
  // A first session the expert picked is kept as picked, either 01:30.
  londonPicked: [
    ["2026-10-25T00:30:00.000Z", "2026-11-01T01:30:00.000Z"],
    ["2026-10-25T01:30:00.000Z", "2026-11-01T01:30:00.000Z"],
  ],
};

function probeOn(zone: string): unknown {
  return JSON.parse(
    execFileSync(TSX, ["-e", PROBE], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: zone },
      encoding: "utf8",
    }).trim(),
  );
}

it.each(HOSTS)("reads the same instants on a %s host", (zone) => {
  expect(probeOn(zone)).toEqual(EXPECTED);
}, 30_000);

describe("a weekly class pattern on a clock-change day", () => {
  const local = (starts: Date[], zone: string) =>
    starts.map((start) => formatInTimeZone(start, zone, "EEE dd MMM HH:mm"));

  it("moves a skipped time forward by the gap and keeps the session and its date", () => {
    const zone = "America/New_York";
    const starts = projectPattern(
      {
        startDate: "2026-03-08",
        rows: [{ weekday: 0, startMinutes: 150 }],
        zone,
      },
      2,
    );
    expect(local(starts, zone)).toEqual([
      "Sun 08 Mar 03:30",
      "Sun 15 Mar 02:30",
    ]);
  });

  it("reads a repeated time as its first occurrence", () => {
    const starts = projectPattern(
      {
        startDate: "2026-10-25",
        rows: [{ weekday: 0, startMinutes: 90 }],
        zone: "Europe/London",
      },
      2,
    );
    expect(starts.map((start) => start.toISOString())).toEqual(
      EXPECTED.londonOverlap,
    );
  });
});

it.each(EXPECTED.londonPicked)(
  "keeps an explicitly picked first session at %s",
  (first, next) => {
    expect(
      seriesStartsFrom(new Date(first), 1, 2, "Europe/London").map((start) =>
        start.toISOString(),
      ),
    ).toEqual([first, next]);
  },
);
