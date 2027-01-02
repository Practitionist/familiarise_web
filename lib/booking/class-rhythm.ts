// The weekly times a class promises its learners. A date the host adds later on another day may be given back.
// Stored on the class as minutes from Sunday 00:00 in its own zone; an empty list promises nothing.

import type { PatternRow } from "@/lib/booking/class-pattern";
import { calendarDayOf } from "@/lib/time/grid-zone";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";
import { MAX_CLASS_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";

const DAY_MINUTES = 24 * 60;

/** The weekday and wall-clock time of a start in `zone`. */
export function weeklyTimeOf(at: Date, zone: string): PatternRow {
  const wall = ScheduleCalculationService.wallClock(at, zone);
  return {
    weekday: calendarDayOf(at, zone).getDay(),
    startMinutes: wall.hour * 60 + wall.minute,
  };
}

/** Weekly times as the class stores them, in week order and once each. */
export const toPromisedTimes = (rows: readonly PatternRow[]): number[] =>
  [...new Set(rows.map((r) => r.weekday * DAY_MINUTES + r.startMinutes))].sort(
    (a, b) => a - b,
  );

export const fromPromisedTimes = (times: readonly number[]): PatternRow[] =>
  times.map((time) => ({
    weekday: Math.floor(time / DAY_MINUTES),
    startMinutes: time % DAY_MINUTES,
  }));

/**
 * The weekdays and times a class meets at most often, as many as it meets a week. A day it meets twice on has two
 * rows; times of one day that overlap are one session placed at different hours, so only the usual one counts.
 */
export function usualTimes(
  starts: readonly Date[],
  zone: string,
  {
    perWeek,
    sessionMinutes,
    perDay = MAX_CLASS_SESSIONS_PER_DAY,
  }: { perWeek: number; sessionMinutes: number; perDay?: number },
): PatternRow[] {
  const counts = new Map<string, PatternRow & { count: number }>();
  for (const start of starts) {
    const row = weeklyTimeOf(start, zone);
    const key = `${row.weekday}:${row.startMinutes}`;
    const seen = counts.get(key);
    counts.set(key, { ...row, count: (seen?.count ?? 0) + 1 });
  }
  const rows: PatternRow[] = [];
  const byCount = [...counts.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.weekday - b.weekday ||
      a.startMinutes - b.startMinutes,
  );
  for (const { weekday, startMinutes } of byCount) {
    if (rows.length >= perWeek) break;
    const sameDay = rows.filter((other) => other.weekday === weekday);
    const overlaps = sameDay.some(
      (other) => Math.abs(other.startMinutes - startMinutes) < sessionMinutes,
    );
    if (sameDay.length < perDay && !overlaps) {
      rows.push({ weekday, startMinutes });
    }
  }
  return rows;
}

interface SeriesArgs {
  starts: readonly Date[];
  zone: string;
  perWeek: number;
  sessionMinutes: number;
}

const weekdaysOf = ({ starts, zone }: SeriesArgs) =>
  starts.map((start) => weeklyTimeOf(start, zone).weekday);
/** The class's page names its weekdays while there are no more of them than it meets a week. */
const namesItsDays = (args: SeriesArgs) =>
  new Set(weekdaysOf(args)).size <= args.perWeek;
const mostAreOn = (weekdays: readonly number[], rows: readonly PatternRow[]) =>
  weekdays.filter((day) => rows.some((row) => row.weekday === day)).length * 2 >
  weekdays.length;

/** The weekly times a series keeps most often: every weekday its page names first, then a day's second hour. */
function weeklyTimesOf(args: SeriesArgs): PatternRow[] {
  const { starts, zone, ...per } = args;
  const usual = usualTimes(starts, zone, per);
  if (!namesItsDays(args)) return usual;
  const days = usualTimes(starts, zone, { ...per, perDay: 1 });
  const second = usual.filter(
    (row) =>
      !days.some(
        (day) =>
          day.weekday === row.weekday && day.startMinutes === row.startMinutes,
      ),
  );
  return [...days, ...second].slice(0, per.perWeek);
}

const withWeek = <T extends SeriesArgs>(args: T): T => ({
  ...args,
  perWeek: Math.max(1, args.perWeek),
});

/**
 * What a class promises once it holds `starts`: the days its page names. When it names none, a stored promise stands
 * while most sessions still keep it.
 */
export function promiseOf(
  args: SeriesArgs & { stored: readonly number[] },
): number[] {
  const series = withWeek(args);
  if (namesItsDays(series)) return toPromisedTimes(weeklyTimesOf(series));
  return mostAreOn(weekdaysOf(series), fromPromisedTimes(args.stored))
    ? [...args.stored]
    : [];
}

/** What a class promises after its whole series moved: the new series' usual times while most of it keeps them, else nothing. */
export function promiseOfMovedSeries(args: SeriesArgs): number[] {
  const series = withWeek(args);
  const rows = weeklyTimesOf(series);
  return mostAreOn(weekdaysOf(series), rows) ? toPromisedTimes(rows) : [];
}

/** Whether a date falls on a day the class did not promise; a class that promised none has no such day. */
export function outsidePromisedDays(
  start: Date,
  promised: readonly number[],
  zone: string,
): boolean {
  const { weekday } = weeklyTimeOf(start, zone);
  return (
    promised.length > 0 &&
    !fromPromisedTimes(promised).some((row) => row.weekday === weekday)
  );
}
