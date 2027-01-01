/** First rows for a weekly class pattern, read from the host's open calendar. */

import type { PatternRow } from "@/lib/booking/class-pattern";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";

/** Evening is when most classes run, so equal times go to the one nearest it. */
const EVENING_MINUTES = 18 * 60;

/**
 * The best weekly time on each weekday, given the instants a whole session is
 * free: the wall time in `zone` open in the most weeks, then the one nearest
 * the evening. Weekdays open in the most weeks come first.
 */
export function openWeeklyTimes(
  freeStarts: readonly number[],
  zone: string,
): PatternRow[] {
  const tally = new Map<string, PatternRow & { dates: Set<number> }>();
  for (const startMs of freeStarts) {
    const { year, month, day, hour, minute } =
      ScheduleCalculationService.wallClock(new Date(startMs), zone);
    // Counted by date, so a time the clocks repeat is one week, not two.
    const date = Date.UTC(year, month - 1, day);
    const weekday = new Date(date).getUTCDay();
    const startMinutes = hour * 60 + minute;
    const key = `${weekday}:${startMinutes}`;
    const seen = tally.get(key);
    if (seen) seen.dates.add(date);
    else tally.set(key, { weekday, startMinutes, dates: new Set([date]) });
  }
  const fromEvening = (row: PatternRow) =>
    Math.abs(row.startMinutes - EVENING_MINUTES);
  const taken = new Set<number>();
  return [...tally.values()]
    .sort(
      (a, b) =>
        b.dates.size - a.dates.size ||
        fromEvening(a) - fromEvening(b) ||
        a.weekday - b.weekday ||
        a.startMinutes - b.startMinutes,
    )
    .filter(({ weekday }) => {
      if (taken.has(weekday)) return false;
      taken.add(weekday);
      return true;
    })
    .map(({ weekday, startMinutes }) => ({ weekday, startMinutes }));
}

/**
 * As many rows as `usual` has: its own weekdays at their open time, a closed
 * one swapped for the next open weekday, and kept as it is when none is left.
 */
export function rowsFromOpenTimes(
  open: readonly PatternRow[],
  usual: readonly PatternRow[],
): PatternRow[] {
  const usualDays = new Set(usual.map((row) => row.weekday));
  const spare = open.filter((row) => !usualDays.has(row.weekday));
  const mondayFirst = (row: PatternRow) => (row.weekday + 6) % 7;
  return usual
    .map(
      (row) =>
        open.find(({ weekday }) => weekday === row.weekday) ??
        spare.shift() ??
        row,
    )
    .sort((a, b) => mondayFirst(a) - mondayFirst(b));
}
