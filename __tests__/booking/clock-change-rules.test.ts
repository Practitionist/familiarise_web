/**
 * @vitest-environment node
 */

/**
 * Local wall times on a clock-change day: a skipped time moves forward by the
 * gap, a repeated time means its first occurrence, and every host reads the
 * same instant. A test cannot change its own host zone, so the host check runs
 * the same probe in child processes with TZ set.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { formatInTimeZone } from "date-fns-tz";

import { projectPattern, seriesStartsFrom } from "@/lib/booking/class-pattern";
import { planEndOf } from "@/lib/booking/entitlement";

import {
  capDaySpans,
  capWeekSpans,
  clockChangeCollisions,
  midnightAutumn,
  shortenedNight,
  midnightCollision,
  midnightReorder,
  santiagoWeek,
  searchDaySpans,
  springReorder,
} from "../fixtures/clock-change-probe";

const TSX = join(process.cwd(), "node_modules/.bin/tsx");
const HOSTS = ["UTC", "America/Los_Angeles", "Asia/Kolkata"] as const;

const PROBE = `
  import { clockChangeProbe } from "./__tests__/fixtures/clock-change-probe";
  console.log(JSON.stringify(clockChangeProbe()));
`;

const EXPECTED = {
  // Nuuk, Sat 27 Mar 2027: Sunday 00:00 (01:00Z) comes before Saturday 23:30 moved to 00:30 (01:30Z).
  midnightReorder: {
    one: ["2027-03-28T01:00:00.000Z"],
    two: ["2027-03-28T01:00:00.000Z", "2027-03-28T01:30:00.000Z"],
  },
  // Nuuk skips Sat 27 Mar 2027 23:00–24:00: Saturday 23:30 moves to Sunday 00:30
  // (01:30Z), onto the Sunday 00:30 row. One session left takes it once.
  midnightCollision: {
    two: {
      starts: ["2027-03-28T01:30:00.000Z", "2027-04-04T00:30:00.000Z"],
      collisions: [
        {
          kind: "moved",
          moved: { date: "2027-03-27", time: "23:30" },
          lands: { date: "2027-03-28", time: "00:30" },
          other: { date: "2027-03-28", time: "00:30" },
          shiftMinutes: 60,
          at: "2027-03-28T01:30:00.000Z",
        },
      ],
    },
    one: { starts: ["2027-03-28T01:30:00.000Z"], collisions: [] },
  },
  // A repeated time never moves a session to another date: the rows land
  // further apart than on the wall clock (Santiago repeats Sat 3 Apr 2027
  // 23:00–24:00, Havana Sun 1 Nov 2026 00:00–01:00).
  midnightAutumn: {
    santiago: {
      starts: ["2027-04-04T02:30:00.000Z", "2027-04-04T04:00:00.000Z"],
      collisions: [],
    },
    havana: {
      starts: ["2026-11-01T03:30:00.000Z", "2026-11-01T04:30:00.000Z"],
      collisions: [],
    },
  },
  // Neither start moves, but the skipped hour between them puts them closer than
  // they look: Nuuk Sat 22:30 (00:30Z) and Sun 01:00 (02:00Z) are 150 minutes
  // apart on the wall clock and 90 apart in time; New York 01:30 EST (06:30Z) and
  // 03:00 EDT (07:00Z) are 90 apart on the wall clock and 30 in time.
  shortenedNight: {
    nuuk: {
      starts: ["2027-03-28T00:30:00.000Z", "2027-04-03T23:30:00.000Z"],
      collisions: [
        {
          kind: "shortened",
          earlier: { date: "2027-03-27", time: "22:30" },
          later: { date: "2027-03-28", time: "01:00" },
          shiftMinutes: 60,
          at: "2027-03-28T02:00:00.000Z",
        },
      ],
    },
    newYork: {
      starts: ["2027-03-14T06:30:00.000Z", "2027-03-21T05:30:00.000Z"],
      collisions: [
        {
          kind: "shortened",
          earlier: { date: "2027-03-14", time: "01:30" },
          later: { date: "2027-03-14", time: "03:00" },
          shiftMinutes: 60,
          at: "2027-03-14T07:00:00.000Z",
        },
      ],
    },
    // 22:30 and 00:00 with two-hour sessions overlap on the wall clock too, so
    // this is no clock-change collision; the allocator refuses the overlap on Save.
    nuukWallOverlap: {
      starts: ["2027-03-28T00:30:00.000Z", "2027-03-28T01:00:00.000Z"],
      collisions: [],
    },
  },
  clockChangeCollisions: {
    // 02:30 moves to 03:30 EDT (07:30Z), onto the 03:30 row: reported, held once,
    // and the class takes the next Sunday instead.
    springSame: {
      starts: ["2027-03-14T07:30:00.000Z", "2027-03-21T06:30:00.000Z"],
      collisions: [
        {
          kind: "moved",
          moved: { date: "2027-03-14", time: "02:30" },
          lands: { date: "2027-03-14", time: "03:30" },
          other: { date: "2027-03-14", time: "03:30" },
          shiftMinutes: 60,
          at: "2027-03-14T07:30:00.000Z",
        },
      ],
    },
    // 90-minute sessions: 02:00 moves to 03:00 EDT and runs to 04:30, past the 03:30 start.
    springOverlap: {
      starts: ["2027-03-14T07:00:00.000Z", "2027-03-21T06:00:00.000Z"],
      collisions: [
        {
          kind: "moved",
          moved: { date: "2027-03-14", time: "02:00" },
          lands: { date: "2027-03-14", time: "03:00" },
          other: { date: "2027-03-14", time: "03:30" },
          shiftMinutes: 60,
          at: "2027-03-14T07:00:00.000Z",
        },
      ],
    },
    // A repeated time takes its first occurrence, which only pulls it earlier:
    // two rows never land closer than they are on the wall clock.
    autumnAdjacent: {
      starts: ["2026-10-25T00:00:00.000Z", "2026-10-25T00:30:00.000Z"],
      collisions: [],
    },
    autumnAcross: {
      starts: ["2026-10-25T00:30:00.000Z", "2026-10-25T02:00:00.000Z"],
      collisions: [],
    },
    autumnLong: {
      starts: ["2026-10-25T00:00:00.000Z", "2026-10-25T02:00:00.000Z"],
      collisions: [],
    },
  },
  // Sun 14 Mar 2027 in New York: 03:00 EDT (07:00Z) comes before the moved 02:30 (07:30Z).
  springReorder: {
    one: ["2027-03-14T07:00:00.000Z"],
    two: ["2027-03-14T07:00:00.000Z", "2027-03-14T07:30:00.000Z"],
  },
  // A cap's day runs from the first instant of the day to the next day's: Santiago's
  // skipped midnight is 04:00Z (01:00 -03), Havana's repeated one the first (04:00Z).
  capDaySpans: {
    santiagoSat: ["2026-09-05T04:00:00.000Z", "2026-09-06T04:00:00.000Z"],
    santiagoSun: ["2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z"],
    havanaSun: ["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"],
  },
  // A searched date is the same day: first instant to the next day's.
  searchDaySpans: {
    santiago: [["2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z"]],
    havana: [["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"]],
  },
  // A cap's week runs Sunday's first instant to the next Sunday's.
  capWeekSpans: {
    santiago: ["2026-09-06T04:00:00.000Z", "2026-09-13T03:00:00.000Z"],
    havana: ["2026-11-01T04:00:00.000Z", "2026-11-08T05:00:00.000Z"],
  },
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
  // The plan, the calendar, checkout and allocation all end week one at 04:00Z.
  santiagoWeek: {
    plan: "2026-09-06T04:00:00.000Z",
    calendar: "2026-09-06T04:00:00.000Z",
    checkout: "2026-09-06T04:00:00.000Z",
    allocation: "2026-09-06T04:00:00.000Z",
    nextWeek: "2026-09-06T04:00:00.000Z",
    nextBatch: 1,
  },
  // One month on lands on Sun 25 Oct's repeated 01:30: the first one (BST).
  londonPlanEnd: "2026-10-25T00:30:00.000Z",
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

it.each(HOSTS)(
  "reads the same instants on a %s host",
  (zone) => {
    expect(probeOn(zone)).toEqual(EXPECTED);
  },
  30_000,
);

describe("a weekly class pattern on a clock-change day", () => {
  const local = (starts: Date[], zone: string) =>
    starts.map((start) => formatInTimeZone(start, zone, "EEE dd MMM HH:mm"));

  it("moves a skipped time forward by the gap and keeps the session and its date", () => {
    const zone = "America/New_York";
    const { starts } = projectPattern(
      {
        startDate: "2026-03-08",
        rows: [{ weekday: 0, startMinutes: 150 }],
        zone,
      },
      { count: 2 },
    );
    expect(local(starts, zone)).toEqual([
      "Sun 08 Mar 03:30",
      "Sun 15 Mar 02:30",
    ]);
  });

  it("reads a repeated time as its first occurrence", () => {
    const { starts } = projectPattern(
      {
        startDate: "2026-10-25",
        rows: [{ weekday: 0, startMinutes: 90 }],
        zone: "Europe/London",
      },
      { count: 2 },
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

it("ends a paid plan's week where the plan, the calendar and checkout end it", () => {
  expect(santiagoWeek()).toEqual(EXPECTED.santiagoWeek);
});

it("ends a months plan on the first of a repeated wall time", () => {
  expect(
    planEndOf(
      new Date("2026-09-25T00:30:00.000Z"),
      1,
      "Europe/London",
    ).toISOString(),
  ).toBe(EXPECTED.londonPlanEnd);
});

it("spans a cap's day from its first instant to the next day's", () => {
  expect(capDaySpans()).toEqual(EXPECTED.capDaySpans);
});

it("spans a cap's week from its Sunday's first instant to the next Sunday's", () => {
  expect(capWeekSpans()).toEqual(EXPECTED.capWeekSpans);
});

it("searches a typed date from its first instant to the next day's", () => {
  expect(searchDaySpans()).toEqual(EXPECTED.searchDaySpans);
});

it("takes a day's sessions in time order before counting them", () => {
  expect(springReorder()).toEqual(EXPECTED.springReorder);
});

it("reports a moved session that runs into another row, and holds only one", () => {
  expect(clockChangeCollisions()).toEqual(EXPECTED.clockChangeCollisions);
});

it("orders sessions by instant across midnight before counting them", () => {
  expect(midnightReorder()).toEqual(EXPECTED.midnightReorder);
});

it("reports a session the clock moves across midnight onto another row", () => {
  expect(midnightCollision()).toEqual(EXPECTED.midnightCollision);
  expect(midnightAutumn()).toEqual(EXPECTED.midnightAutumn);
});

it("reports two unmoved sessions that the skipped hour between them makes overlap", () => {
  expect(shortenedNight()).toEqual(EXPECTED.shortenedNight);
});
