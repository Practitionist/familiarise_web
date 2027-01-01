/**
 * One date of a class's weekly pattern changed by the host: moved to another
 * time, or skipped, which adds a date at the end so the class keeps its number
 * of sessions. Pure; the allocator judges every resulting time when it is saved.
 */
import { MAX_CLASS_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import { classSessionsPerDay } from "@/lib/booking/class-day-counts";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";

export type DateChange = { kind: "skip" } | { kind: "move"; to: string };

/** The host's changes, by the instant the pattern gives the date. */
export type DateChanges = ReadonlyMap<number, DateChange>;

export interface SeriesDate {
  /** Where the pattern puts it, which names the date whatever was done to it. */
  patternMs: number;
  /** When the class meets; null for a skipped date. */
  startMs: number | null;
}

/** How many dates to project so `count` are left once the skipped ones are out. */
export function datesToProject(count: number, changes: DateChanges): number {
  const skipped = [...changes.values()].filter((c) => c.kind === "skip");
  return count + skipped.length;
}

/** The series in time order: `count` sessions, with the skipped dates kept in their place. */
export function changedSeries(
  projected: readonly Date[],
  count: number,
  changes: DateChanges,
): SeriesDate[] {
  const series: SeriesDate[] = [];
  let sessions = 0;
  for (const date of projected) {
    if (sessions >= count) break;
    const patternMs = date.getTime();
    const change = changes.get(patternMs);
    if (change?.kind === "skip") {
      series.push({ patternMs, startMs: null });
      continue;
    }
    sessions += 1;
    series.push({
      patternMs,
      startMs: change?.kind === "move" ? Date.parse(change.to) : patternMs,
    });
  }
  return series.sort(
    (a, b) => (a.startMs ?? a.patternMs) - (b.startMs ?? b.patternMs),
  );
}

/**
 * The starts a changed series may not keep: one that runs into another session
 * of the class, or falls on a day that then holds more than a class may meet.
 */
export function seriesClashes(
  starts: readonly number[],
  { sessionMinutes, zone }: { sessionMinutes: number; zone: string },
): ReadonlyMap<number, string> {
  const clashes = new Map<number, string>();
  const length = sessionMinutes * 60_000;
  const perDay = classSessionsPerDay(
    starts.map((startMs) => new Date(startMs)),
    zone,
  );
  starts.forEach((startMs, index) => {
    const runsInto = starts.some(
      (other, i) => i !== index && Math.abs(other - startMs) < length,
    );
    const day = ScheduleCalculationService.dayKey(new Date(startMs), zone);
    if (runsInto) clashes.set(startMs, "Overlaps another session");
    else if ((perDay.get(day) ?? 0) > MAX_CLASS_SESSIONS_PER_DAY) {
      clashes.set(startMs, "Too many sessions on this day");
    }
  });
  return clashes;
}
