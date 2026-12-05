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
 * Two rows of one day the wall clock keeps apart but a clock change runs
 * together: the moved session would overlap the other, so only one is held.
 */
export interface PatternCollision {
  /** The local date both fall on, `yyyy-MM-dd`. */
  date: string;
  /** The time entered for the session the clocks moved, and where it lands ("02:30" → "03:30"). */
  movedFrom: string;
  movedTo: string;
  /** The time entered for the session it runs into. */
  other: string;
  /** Where the moved session would start. */
  at: Date;
}

export interface PatternProjection {
  starts: Date[];
  collisions: PatternCollision[];
}

export interface ProjectOptions {
  count: number;
  /** Session length; two sessions of one day collide when their windows overlap. */
  sessionMinutes?: number;
  /** Starts before this are skipped rather than counted. */
  notBeforeMs?: number;
}

function timeLabel(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * The first `count` starts of the pattern from its start date, in time order,
 * with every clock-change collision met on the way. A start in the past or
 * before `notBeforeMs` is skipped rather than counted, and so is the later
 * session of a collision, so the class still gets `count` sessions.
 */
export function projectPattern(
  pattern: ClassPattern,
  { count, sessionMinutes = 30, notBeforeMs = 0 }: ProjectOptions,
): PatternProjection {
  const [y, m, d] = pattern.startDate.split("-").map(Number);
  const sessionMs = sessionMinutes * 60_000;
  const starts: Date[] = [];
  const collisions: PatternCollision[] = [];
  type Resolved = { offset: number; entered: number; start: Date };
  const held: Resolved[] = [];

  const take = (session: Resolved) => {
    if (starts.length >= count) return;
    const ms = session.start.getTime();
    // The allocator holds only whole UTC half-hours.
    if (ms % ATOM_MS !== 0) return;
    if (ms < notBeforeMs) return;
    // Apart on the wall clock, overlapping once resolved: only a clock change does that.
    const runsInto = held.find(
      (other) =>
        other.offset === session.offset &&
        Math.abs(other.entered - session.entered) >= sessionMinutes &&
        Math.abs(other.start.getTime() - ms) < sessionMs,
    );
    if (runsInto) {
      const landed = (s: Resolved) =>
        formatInViewerZone(s.start, pattern.zone, "HH:mm");
      const moved =
        landed(session) === timeLabel(session.entered) ? runsInto : session;
      const other = moved === session ? runsInto : session;
      collisions.push({
        date: formatInViewerZone(moved.start, pattern.zone, "yyyy-MM-dd"),
        movedFrom: timeLabel(moved.entered),
        movedTo: landed(moved),
        other: timeLabel(other.entered),
        at: moved.start,
      });
      return;
    }
    held.push(session);
    starts.push(session.start);
  };

  // A skipped time moves forward, at most into the next day, and can pass a
  // later row there; a day's sessions are taken once the next day is resolved.
  let pending: Resolved[] = [];
  for (
    let offset = 0;
    offset < MAX_DAYS_SCANNED && starts.length < count;
    offset += 1
  ) {
    // A local-noon date only names the calendar day; its fields are read, never its instant.
    const day = new Date(y, m - 1, d + offset, 12);
    for (const row of pattern.rows) {
      if (row.weekday !== day.getDay()) continue;
      pending.push({
        offset,
        entered: row.startMinutes,
        start: cellInstant(
          day,
          Math.floor(row.startMinutes / 60),
          row.startMinutes % 60,
          pattern.zone,
        ),
      });
    }
    pending.sort(
      (a, b) =>
        a.start.getTime() - b.start.getTime() ||
        a.offset - b.offset ||
        a.entered - b.entered,
    );
    while (pending.length > 0 && pending[0].offset < offset) {
      take(pending[0]);
      pending = pending.slice(1);
    }
  }
  pending.forEach(take);
  return { starts, collisions };
}

function minutesOf(label: string): number {
  const [h, m] = label.split(":").map(Number);
  return h * 60 + m;
}

/** What the host reads for a collision: the date, both times, and why. */
export function patternCollisionCopy(
  collision: PatternCollision,
  zone: string,
): string {
  const shift = minutesOf(collision.movedTo) - minutesOf(collision.movedFrom);
  const by = shift === 60 ? "an hour" : `${shift} minutes`;
  const date = formatInViewerZone(collision.at, zone, "EEE d MMM yyyy");
  return `On ${date} the clocks go forward ${by}, so ${collision.movedFrom} doesn't exist that day: the ${collision.movedFrom} session would move to ${collision.movedTo} and run into the ${collision.other} session. Change one of the two times.`;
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
  const { starts } = projectPattern(
    {
      startDate: formatInViewerZone(first, zone, "yyyy-MM-dd"),
      rows: Array.from({ length: perWeek }, (_, i) => ({
        weekday: (weekday + i * gap) % 7,
        startMinutes: hours * 60 + minutes,
      })),
      zone,
    },
    { count },
  );
  const wall = (at: Date) => formatInViewerZone(at, zone, "yyyy-MM-dd HH:mm");
  return starts.length > 0 && wall(starts[0]) === wall(first)
    ? [first, ...starts.slice(1)]
    : starts;
}
