/**
 * Every instant the clock-change rules pin, computed in one process so a test
 * can run it in-process and in child processes with another host zone.
 */

import { projectPattern, seriesStartsFrom } from "@/lib/booking/class-pattern";
import {
  firstCycleWindow,
  planEndOf,
  planWeekStartsAt,
  subscriptionEntitlement,
  weeksPlanEndOf,
} from "@/lib/booking/entitlement";
import {
  schedulingDayBucket,
  schedulingWeekBucket,
} from "@/lib/scheduling/allocationMessages";
import { parseSearchDays } from "@/lib/stream/search-date";
import { dayRangeBounds, dayStartInstant } from "@/lib/time/grid-zone";

const iso = (starts: Date[]) => starts.map((start) => start.toISOString());
const span = ({ start, end }: { start: Date; end: Date }) => iso([start, end]);

function sundays(startDate: string, startMinutes: number, zone: string) {
  return iso(
    projectPattern(
      { startDate, rows: [{ weekday: 0, startMinutes }], zone },
      { count: 2 },
    ).starts,
  );
}

/**
 * A two-week, two-a-week Santiago plan bought Sun 30 Aug 2026 10:00 with one
 * session held, read at 03:15Z on 6 Sep. Its first week ends at local midnight
 * on Sun 6 Sep, which the clocks skip (00:00 -04 becomes 01:00 -03 at 04:00Z).
 */
export function santiagoWeek() {
  const zone = "America/Santiago";
  const start = new Date("2026-08-30T14:00:00.000Z");
  const plan = { sessionsPerWeek: 2, durationInMonths: 1 };
  const input = {
    ...plan,
    sessionsTotal: 4,
    sessionsRefunded: 0,
    occurrences: [
      {
        startsAt: "2026-08-31T14:00:00.000Z",
        endsAt: "2026-08-31T15:00:00.000Z",
        completionStatus: "SCHEDULED",
      },
    ],
    schedulingPeriodStartsAt: start,
    schedulingTimezone: zone,
    planEndsAt: weeksPlanEndOf(start, 2, zone),
  };
  const { cycle } = subscriptionEntitlement({
    ...input,
    now: new Date("2026-09-06T03:15:00.000Z"),
  });
  return {
    plan: weeksPlanEndOf(start, 1, zone).toISOString(),
    calendar: dayRangeBounds(
      new Date(2026, 7, 30, 12),
      new Date(2026, 8, 5, 12),
      zone,
    ).end.toISOString(),
    checkout: firstCycleWindow(plan, start, zone).end.toISOString(),
    allocation: cycle.windowEnd.toISOString(),
    nextWeek: planWeekStartsAt(input, 1).toISOString(),
    nextBatch: cycle.nextBatch,
  };
}

/** The cap messages' day spans around Santiago's skipped and Havana's repeated midnight. */
export function capDaySpans() {
  const day = (at: string, zone: string) =>
    span(schedulingDayBucket(new Date(at), zone));
  return {
    santiagoSat: day("2026-09-05T12:00:00Z", "America/Santiago"),
    santiagoSun: day("2026-09-06T12:00:00Z", "America/Santiago"),
    havanaSun: day("2026-11-01T12:00:00Z", "America/Havana"),
  };
}

/** The cap messages' week spans for the weeks that open on those two Sundays. */
export function capWeekSpans() {
  const week = (at: string, zone: string) =>
    span(schedulingWeekBucket(new Date(at), zone));
  return {
    santiago: week("2026-09-08T12:00:00Z", "America/Santiago"),
    havana: week("2026-11-03T12:00:00Z", "America/Havana"),
  };
}

/** The chat search's day range for a typed date on those two Sundays. */
export function searchDaySpans() {
  const day = (term: string, zone: string) =>
    parseSearchDays(term, new Date("2026-12-01T12:00:00Z"), zone).map(span);
  return {
    santiago: day("2026-09-06", "America/Santiago"),
    havana: day("2026-11-01", "America/Havana"),
  };
}

/** Two Sunday rows in New York from Sun 14 Mar 2027, when 02:00–03:00 is skipped. */
function newYorkSpring(minutes: number[], count: number) {
  return iso(
    projectPattern(
      {
        startDate: "2027-03-14",
        rows: minutes.map((startMinutes) => ({ weekday: 0, startMinutes })),
        zone: "America/New_York",
      },
      { count },
    ).starts,
  );
}

/** 02:30 moves to 03:30 EDT, after a 03:00 row: the day's starts come in time order. */
export function springReorder() {
  return {
    one: newYorkSpring([150, 180], 1),
    two: newYorkSpring([150, 180], 2),
  };
}

/** A day's rows as `{ starts, collisions }` for `sessionMinutes`-long sessions. */
function sundaysOn(
  startDate: string,
  zone: string,
  minutes: number[],
  sessionMinutes: number,
) {
  const { starts, collisions } = projectPattern(
    {
      startDate,
      rows: minutes.map((startMinutes) => ({ weekday: 0, startMinutes })),
      zone,
    },
    { count: 2, sessionMinutes },
  );
  return {
    starts: iso(starts),
    collisions: collisions.map(({ at, ...rest }) => ({
      ...rest,
      at: at.toISOString(),
    })),
  };
}

/**
 * New York on Sun 14 Mar 2027 (02:00–03:00 skipped) and London on Sun 25 Oct
 * 2026 (01:00–02:00 repeated): where moved times run into another row.
 */
export function clockChangeCollisions() {
  const ny = "America/New_York";
  const london = "Europe/London";
  return {
    springSame: sundaysOn("2027-03-14", ny, [150, 210], 30),
    springOverlap: sundaysOn("2027-03-14", ny, [120, 210], 90),
    autumnAdjacent: sundaysOn("2026-10-25", london, [60, 90], 30),
    autumnAcross: sundaysOn("2026-10-25", london, [90, 120], 30),
    autumnLong: sundaysOn("2026-10-25", london, [60, 120], 60),
  };
}

/** Rows given as [weekday, minutes], projected from `startDate` as `{ starts, collisions }`. */
function rowsFrom(
  zone: string,
  startDate: string,
  rows: [number, number][],
  count: number,
  sessionMinutes = 30,
) {
  const { starts, collisions } = projectPattern(
    {
      startDate,
      rows: rows.map(([weekday, startMinutes]) => ({ weekday, startMinutes })),
      zone,
    },
    { count, sessionMinutes },
  );
  return {
    starts: iso(starts),
    collisions: collisions.map(({ at, ...rest }) => ({
      ...rest,
      at: at.toISOString(),
    })),
  };
}

/**
 * Nuuk skips Sat 27 Mar 2027 23:00–24:00: a Saturday 23:30 row moves to Sunday
 * 00:30 (01:30Z), after a Sunday 00:00 row (01:00Z).
 */
export function midnightReorder() {
  const rows: [number, number][] = [
    [6, 23 * 60 + 30],
    [0, 0],
  ];
  return {
    one: rowsFrom("America/Nuuk", "2027-03-27", rows, 1).starts,
    two: rowsFrom("America/Nuuk", "2027-03-27", rows, 2).starts,
  };
}

/** Nuuk's Saturday 23:30 and Sunday 00:30 rows, which the skip lands together. */
export function midnightCollision() {
  const rows: [number, number][] = [
    [6, 23 * 60 + 30],
    [0, 30],
  ];
  return {
    two: rowsFrom("America/Nuuk", "2027-03-27", rows, 2),
    one: rowsFrom("America/Nuuk", "2027-03-27", rows, 1),
  };
}

/** Saturday 23:30 and an early Sunday row where the clocks go back around midnight. */
export function midnightAutumn() {
  return {
    santiago: rowsFrom(
      "America/Santiago",
      "2027-04-03",
      [
        [6, 23 * 60 + 30],
        [0, 0],
      ],
      2,
    ),
    havana: rowsFrom(
      "America/Havana",
      "2026-10-31",
      [
        [6, 23 * 60 + 30],
        [0, 30],
      ],
      2,
    ),
  };
}

/** Rows on either side of a skipped hour, neither inside it. */
export function shortenedNight() {
  return {
    nuuk: rowsFrom(
      "America/Nuuk",
      "2027-03-27",
      [
        [6, 22 * 60 + 30],
        [0, 60],
      ],
      2,
      120,
    ),
    newYork: rowsFrom(
      "America/New_York",
      "2027-03-14",
      [
        [0, 90],
        [0, 180],
      ],
      2,
      90,
    ),
    nuukWallOverlap: rowsFrom(
      "America/Nuuk",
      "2027-03-27",
      [
        [6, 22 * 60 + 30],
        [0, 0],
      ],
      2,
      120,
    ),
  };
}

export function clockChangeProbe() {
  return {
    shortenedNight: shortenedNight(),
    midnightCollision: midnightCollision(),
    midnightAutumn: midnightAutumn(),
    midnightReorder: midnightReorder(),
    clockChangeCollisions: clockChangeCollisions(),
    springReorder: springReorder(),
    searchDaySpans: searchDaySpans(),
    capWeekSpans: capWeekSpans(),
    capDaySpans: capDaySpans(),
    havanaDayStart: dayStartInstant(
      new Date(2026, 10, 1, 12),
      "America/Havana",
    ).toISOString(),
    newYorkGap: sundays("2026-03-08", 150, "America/New_York"),
    londonOverlap: sundays("2026-10-25", 90, "Europe/London"),
    londonPicked: ["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"].map(
      (first) => iso(seriesStartsFrom(new Date(first), 1, 2, "Europe/London")),
    ),
    santiagoWeek: santiagoWeek(),
    // A months plan bought at the first 01:30 London has on Fri 25 Sep 2026.
    londonPlanEnd: planEndOf(
      new Date("2026-09-25T00:30:00.000Z"),
      1,
      "Europe/London",
    ).toISOString(),
  };
}
