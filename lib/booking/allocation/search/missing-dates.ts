// The dates a class's automatic search could not fill, and the nearest times that would do instead.

import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";
import type { RowSpan } from "@/lib/booking/allocation/search/constants";
import type { MissingClassDate } from "@/lib/scheduling/missing-dates";
import { ATOM_MS, calendarDayOf, cellInstant } from "@/lib/time/grid-zone";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";

/** How many other times each date is offered, on as many different days. */
const FREE_TIMES_PER_DATE = 3;

interface ShortSearch {
  /** Every session start the class would hold: the saved ones and the ones this search placed. */
  placed: readonly Date[];
  /** How many sessions have no time. */
  missing: number;
  sessionsPerWeek: number;
  maxPerDay: number;
  slotsPerCall: number;
  timeZone: string;
  /** The first and the last instant a session may take. */
  from: Date;
  until: Date;
  /** The host's open hours in that period. */
  spans: readonly RowSpan[];
  isOpen: (atomMs: number) => boolean;
  isCohostClosed: (atomMs: number) => boolean;
  isBooked: (atomMs: number) => boolean;
}

interface Rhythm {
  weekday: number;
  minutes: number;
}

const dayKeyOf = (ms: number, zone: string) =>
  ScheduleCalculationService.dayKey(new Date(ms), zone);
const weekKeyOf = (ms: number, zone: string) =>
  ScheduleCalculationService.weekKey(new Date(ms), zone);

function rhythmOf(at: Date, zone: string): Rhythm {
  const wall = ScheduleCalculationService.wallClock(at, zone);
  return {
    weekday: calendarDayOf(at, zone).getDay(),
    minutes: wall.hour * 60 + wall.minute,
  };
}

/**
 * The weekdays and times the class meets at most often, as many as it meets a week. A day it meets twice on has two
 * rows; times of one day that overlap are one session placed at different hours, so only the usual one counts.
 */
function usualRows(search: ShortSearch): Rhythm[] {
  const counts = new Map<string, Rhythm & { count: number }>();
  for (const start of search.placed) {
    const row = rhythmOf(start, search.timeZone);
    const key = `${row.weekday}:${row.minutes}`;
    const seen = counts.get(key);
    counts.set(key, { ...row, count: (seen?.count ?? 0) + 1 });
  }
  const lengthMinutes = (search.slotsPerCall * SCHEDULING_INTERVAL_MS) / 60_000;
  const rows: Rhythm[] = [];
  const byCount = [...counts.values()].sort(
    (a, b) =>
      b.count - a.count || a.weekday - b.weekday || a.minutes - b.minutes,
  );
  for (const row of byCount) {
    if (rows.length >= search.sessionsPerWeek) break;
    const sameDay = rows.filter((other) => other.weekday === row.weekday);
    const overlaps = sameDay.some(
      (other) => Math.abs(other.minutes - row.minutes) < lengthMinutes,
    );
    if (sameDay.length < search.maxPerDay && !overlaps) rows.push(row);
  }
  return rows;
}

const atomsFrom = (startMs: number, count: number) =>
  Array.from({ length: count }, (_, i) => startMs + i * ATOM_MS);

/** Why the class can't meet at a time, or null when nothing stands in its way. */
function reasonAt(
  startMs: number,
  search: ShortSearch,
): MissingClassDate["reason"] | null {
  const atoms = atomsFrom(startMs, search.slotsPerCall);
  if (!atoms.every(search.isOpen)) return "closed";
  if (atoms.some(search.isCohostClosed)) return "cohost";
  return atoms.some(search.isBooked) ? "taken" : null;
}

/** The usual dates of the weeks that hold fewer sessions than the class meets a week, earliest first. */
function failingDates(
  search: ShortSearch,
  rows: readonly Rhythm[],
): { startMs: number; reason: MissingClassDate["reason"] }[] {
  const { timeZone } = search;
  const perWeek = new Map<string, number>();
  const heldOn = new Map<string, number[]>();
  for (const start of search.placed) {
    const startMs = start.getTime();
    const week = weekKeyOf(startMs, timeZone);
    perWeek.set(week, (perWeek.get(week) ?? 0) + 1);
    const day = dayKeyOf(startMs, timeZone);
    heldOn.set(day, [...(heldOn.get(day) ?? []), startMs]);
  }
  const lengthMs = search.slotsPerCall * SCHEDULING_INTERVAL_MS;
  /** The usual starts of a day that no session of it covers: one placed at another hour stands in for one of them. */
  const lackingOn = (day: Date): number[] => {
    const usual = rows
      .filter((row) => row.weekday === day.getDay())
      .map((row) =>
        cellInstant(
          day,
          Math.floor(row.minutes / 60),
          row.minutes % 60,
          timeZone,
        ).getTime(),
      )
      .sort((a, b) => a - b);
    if (usual.length === 0) return [];
    const held = heldOn.get(dayKeyOf(usual[0], timeZone)) ?? [];
    const open = usual.filter((startMs) => !held.includes(startMs));
    return open.slice(held.length - (usual.length - open.length));
  };
  const failing: { startMs: number; reason: MissingClassDate["reason"] }[] = [];
  const day = calendarDayOf(search.from, timeZone);
  while (
    failing.length < search.missing &&
    cellInstant(day, 0, 0, timeZone).getTime() < search.until.getTime()
  ) {
    for (const startMs of lackingOn(day)) {
      const week = weekKeyOf(startMs, timeZone);
      const inPeriod =
        startMs >= search.from.getTime() &&
        startMs + lengthMs <= search.until.getTime() &&
        startMs % ATOM_MS === 0;
      const lacksSession = (perWeek.get(week) ?? 0) < search.sessionsPerWeek;
      const reason =
        inPeriod && lacksSession ? reasonAt(startMs, search) : null;
      if (reason && failing.length < search.missing) {
        failing.push({ startMs, reason });
        perWeek.set(week, (perWeek.get(week) ?? 0) + 1);
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return failing;
}

/**
 * For each session without a time, the date the class would usually meet on, why it can't, and the three nearest
 * free times. Any one time of each date can be saved together: an offered time counts as taken for the later dates,
 * and for the number of sessions its day may hold.
 */
export function missingClassDates(search: ShortSearch): MissingClassDate[] {
  const { timeZone, slotsPerCall, maxPerDay } = search;
  const rows = usualRows(search);
  if (rows.length === 0 || search.missing <= 0) return [];

  const perDay = new Map<string, number>();
  const countOn = (ms: number) => {
    const key = dayKeyOf(ms, timeZone);
    perDay.set(key, (perDay.get(key) ?? 0) + 1);
  };
  search.placed.forEach((start) => countOn(start.getTime()));

  const lengthMs = slotsPerCall * SCHEDULING_INTERVAL_MS;
  const free: { at: number; day: string; minutes: number }[] = [];
  const seen = new Set<number>();
  for (const span of search.spans) {
    const first = Math.ceil(span.start.getTime() / ATOM_MS) * ATOM_MS;
    for (let at = first; at < span.endMs; at += ATOM_MS) {
      const inPeriod =
        at >= search.from.getTime() && at + lengthMs <= search.until.getTime();
      if (!inPeriod || seen.has(at) || reasonAt(at, search) !== null) continue;
      seen.add(at);
      const { minutes } = rhythmOf(new Date(at), timeZone);
      free.push({ at, day: dayKeyOf(at, timeZone), minutes });
    }
  }

  const offered = new Set<number>();
  return failingDates(search, rows).map(({ startMs, reason }) => {
    const usual = rhythmOf(new Date(startMs), timeZone).minutes;
    // Each day's time nearest the usual one.
    const bestOfDay = new Map<string, { at: number; off: number }>();
    for (const { at, day, minutes } of free) {
      if ((perDay.get(day) ?? 0) >= maxPerDay) continue;
      if (atomsFrom(at, slotsPerCall).some((atom) => offered.has(atom))) {
        continue;
      }
      const off = Math.abs(minutes - usual);
      const best = bestOfDay.get(day);
      if (!best || off < best.off || (off === best.off && at < best.at)) {
        bestOfDay.set(day, { at, off });
      }
    }
    const nearest = [...bestOfDay.values()]
      .map(({ at }) => at)
      .sort((a, b) => Math.abs(a - startMs) - Math.abs(b - startMs) || b - a)
      .slice(0, FREE_TIMES_PER_DATE)
      .sort((a, b) => a - b);
    for (const at of nearest) {
      countOn(at);
      atomsFrom(at, slotsPerCall).forEach((atom) => offered.add(atom));
    }
    return {
      startsAt: new Date(startMs).toISOString(),
      reason,
      free: nearest.map((at) => new Date(at).toISOString()),
    };
  });
}
