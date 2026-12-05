/**
 * A class's weekly pattern ("Mon and Thu at 18:00, starting 1 Dec") projected
 * into its N session starts, on the host's wall clock. Every start is a local
 * date plus a local time resolved in the host's zone, so a daylight-saving
 * change between sessions keeps them at 18:00 rather than drifting an hour.
 * On a change day a skipped time moves forward by the gap and a repeated time
 * means its first occurrence, whatever zone the code runs in.
 *
 * Pure and Prisma-free: the scheduler previews it in the browser and the
 * allocator re-checks every resulting time when the host saves.
 */

import { fromZonedTime } from "date-fns-tz";

import { atomPhaseMinutes, cellInstant } from "@/lib/time/grid-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

const ATOM_MS = 30 * 60_000;
/** One pattern never needs more than a year and a half to place a long class. */
const MAX_DAYS_SCANNED = 550;

export interface PatternRow {
  /** 0 = Sunday … 6 = Saturday, in the host's zone. */
  weekday: number;
  /** Minutes after local midnight, on the zone's atom phase (1080 for 18:00, 1095 for 18:15 at +05:45). */
  startMinutes: number;
}

export interface ClassPattern {
  /** First local date the class may meet, `yyyy-MM-dd` in `zone`. */
  startDate: string;
  rows: PatternRow[];
  zone: string;
}

export type PatternProblem =
  | "NO_ROWS"
  | "BAD_START_DATE"
  | "OFF_GRID_TIME"
  | "DUPLICATE_ROW"
  | "TOO_MANY_PER_DAY";

/** The zone's atom phase on `startDate`, read at local noon; an unreadable date reads now. */
export function startDatePhase(startDate: string, zone: string): number {
  const noon = fromZonedTime(`${startDate}T12:00:00`, zone);
  return atomPhaseMinutes(
    zone,
    Number.isNaN(noon.getTime()) ? new Date() : noon,
  );
}

/** Why a pattern can't be projected, or null when it can. */
export function patternProblem(
  pattern: ClassPattern,
  perDayCap: number,
): PatternProblem | null {
  if (pattern.rows.length === 0) return "NO_ROWS";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pattern.startDate)) return "BAD_START_DATE";
  const phase = startDatePhase(pattern.startDate, pattern.zone);
  const seen = new Set<string>();
  const perDay = new Map<number, number>();
  for (const row of pattern.rows) {
    if (
      !Number.isInteger(row.weekday) ||
      row.weekday < 0 ||
      row.weekday > 6 ||
      row.startMinutes < 0 ||
      row.startMinutes >= 24 * 60 ||
      // A local time must land on the UTC half-hour grid: :15 or :45 in a :45-offset zone.
      (row.startMinutes - phase) % 30 !== 0
    ) {
      return "OFF_GRID_TIME";
    }
    const key = `${row.weekday}:${row.startMinutes}`;
    if (seen.has(key)) return "DUPLICATE_ROW";
    seen.add(key);
    perDay.set(row.weekday, (perDay.get(row.weekday) ?? 0) + 1);
  }
  for (const count of perDay.values()) {
    if (count > perDayCap) return "TOO_MANY_PER_DAY";
  }
  return null;
}

export const PATTERN_PROBLEM_COPY: Record<PatternProblem, string> = {
  NO_ROWS: "Add at least one weekday and time.",
  BAD_START_DATE: "Pick the date the class starts.",
  OFF_GRID_TIME: "Pick each time from the list.",
  DUPLICATE_ROW: "Two rows have the same day and time.",
  TOO_MANY_PER_DAY: "A class meets at most twice on one day.",
};

/**
 * The first `count` starts of the pattern from its start date, in time order.
 * A start in the past or before `notBeforeMs` is skipped rather than counted,
 * so the class still gets `count` sessions.
 */
export function projectPattern(
  pattern: ClassPattern,
  count: number,
  notBeforeMs = 0,
): Date[] {
  const [y, m, d] = pattern.startDate.split("-").map(Number);
  const starts: Date[] = [];
  for (
    let offset = 0;
    offset < MAX_DAYS_SCANNED && starts.length < count;
    offset += 1
  ) {
    // A local-noon date only names the calendar day; its fields are read, never its instant.
    const day = new Date(y, m - 1, d + offset, 12);
    // A skipped time moves forward and can pass a later row, so order the day by instant.
    const dayStarts = pattern.rows
      .filter((row) => row.weekday === day.getDay())
      .map((row) =>
        cellInstant(
          day,
          Math.floor(row.startMinutes / 60),
          row.startMinutes % 60,
          pattern.zone,
        ),
      )
      .sort((a, b) => a.getTime() - b.getTime());
    for (const start of dayStarts) {
      if (starts.length >= count) break;
      // The allocator holds only whole UTC half-hours.
      if (start.getTime() % ATOM_MS !== 0) continue;
      if (start.getTime() < notBeforeMs) continue;
      starts.push(start);
    }
  }
  return starts;
}

/** The 30-minute atom starts the allocator takes for these sessions. */
export function sessionAtoms(
  starts: readonly Date[],
  sessionMinutes: number,
): string[] {
  const atomsPerSession = Math.max(1, Math.ceil(sessionMinutes / 30));
  return starts.flatMap((start) =>
    Array.from({ length: atomsPerSession }, (_, i) =>
      new Date(start.getTime() + i * ATOM_MS).toISOString(),
    ),
  );
}

/**
 * The default series a class gets from just a first session: its weekday and
 * local time, then `sessionsPerWeek` meetings spread across each week (2 → the
 * first day and three days later; 3 → every other day), on the host's clock.
 * The first session stays the instant picked, even the second of a repeated time.
 */
export function seriesStartsFrom(
  first: Date,
  sessionsPerWeek: number,
  count: number,
  zone: string,
): Date[] {
  const perWeek = Math.min(7, Math.max(1, Math.trunc(sessionsPerWeek)));
  const gap = Math.floor(7 / perWeek);
  const weekday = Number(formatInViewerZone(first, zone, "i")) % 7;
  const [hours, minutes] = formatInViewerZone(first, zone, "HH:mm")
    .split(":")
    .map(Number);
  const starts = projectPattern(
    {
      startDate: formatInViewerZone(first, zone, "yyyy-MM-dd"),
      rows: Array.from({ length: perWeek }, (_, i) => ({
        weekday: (weekday + i * gap) % 7,
        startMinutes: hours * 60 + minutes,
      })),
      zone,
    },
    count,
  );
  const wall = (at: Date) => formatInViewerZone(at, zone, "yyyy-MM-dd HH:mm");
  return starts.length > 0 && wall(starts[0]) === wall(first)
    ? [first, ...starts.slice(1)]
    : starts;
}
