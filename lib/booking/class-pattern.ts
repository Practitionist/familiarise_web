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

import {
  atomPhaseMinutes,
  calendarDateKey,
  cellInstant,
  zoneOffsetMinutes,
} from "@/lib/time/grid-zone";
import {
  formatClockTime,
  formatDateTimeLabel,
  formatDayLabel,
} from "@/lib/time/display";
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
  | "OVERLAPPING_ROWS"
  | "TOO_MANY_PER_DAY";

/** The zone's atom phase on `startDate`, read at local noon; an unreadable date reads now. */
export function startDatePhase(startDate: string, zone: string): number {
  const noon = fromZonedTime(`${startDate}T12:00:00`, zone);
  return atomPhaseMinutes(
    zone,
    Number.isNaN(noon.getTime()) ? new Date() : noon,
  );
}

const WEEK_MINUTES = 7 * 24 * 60;

/** The first two rows whose sessions overlap on the wall clock, across midnight and the week's end too. */
function overlappingRows(
  rows: readonly PatternRow[],
  sessionMinutes: number,
): [PatternRow, PatternRow] | null {
  const atOf = (row: PatternRow) => row.weekday * 24 * 60 + row.startMinutes;
  const inOrder = [...rows].sort((a, b) => atOf(a) - atOf(b));
  for (const [i, row] of inOrder.entries()) {
    const next = inOrder[(i + 1) % inOrder.length];
    const gap = (atOf(next) - atOf(row) + WEEK_MINUTES) % WEEK_MINUTES;
    if (next !== row && gap < sessionMinutes) return [row, next];
  }
  return null;
}

/** Why a pattern can't be projected, or null when it can. */
export function patternProblem(
  pattern: ClassPattern,
  perDayCap: number,
  sessionMinutes = 30,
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
  return overlappingRows(pattern.rows, sessionMinutes)
    ? "OVERLAPPING_ROWS"
    : null;
}

const PATTERN_PROBLEM_COPY: Record<PatternProblem, string> = {
  NO_ROWS: "Add at least one weekday and time.",
  BAD_START_DATE: "Pick the date the class starts.",
  OFF_GRID_TIME: "Pick each time from the list.",
  DUPLICATE_ROW: "Two rows have the same day and time.",
  OVERLAPPING_ROWS: "Two sessions overlap. Change one of the two times.",
  TOO_MANY_PER_DAY: "A class meets at most twice on one day.",
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** What the host reads for a problem; an overlap names both sessions. */
export function patternProblemCopy(
  problem: PatternProblem,
  pattern: ClassPattern,
  sessionMinutes: number,
): string {
  const pair =
    problem === "OVERLAPPING_ROWS" &&
    overlappingRows(pattern.rows, sessionMinutes);
  if (!pair) return PATTERN_PROBLEM_COPY[problem];
  const [first, second] = pair.map(
    (row) =>
      `${WEEKDAYS[row.weekday]} ${formatClockTime(new Date(row.startMinutes * 60_000), { zone: "UTC" })}`,
  );
  return `${first} and ${second} overlap, because each session is ${sessionMinutes} minutes long. Change one of the two times.`;
}

/** A local date (`yyyy-MM-dd`) and time ("23:30") in the pattern's zone. */
export interface WallTime {
  date: string;
  time: string;
}

/**
 * Two sessions the wall clock keeps apart but a clock change runs together,
 * so only one is held: either a skipped start moves onto the other session,
 * or neither start moves but the skipped stretch between them overlaps them.
 */
export type PatternCollision =
  | {
      kind: "moved";
      /** The session whose start the clocks skip, as entered. */
      moved: WallTime;
      /** Where it would start instead, possibly on the next date. */
      lands: WallTime;
      /** The session it runs into, as entered. */
      other: WallTime;
      /** How far the clocks jump there, from the zone's own offsets. */
      shiftMinutes: number;
      /** Where the moved session would start. */
      at: Date;
    }
  | {
      kind: "shortened";
      /** The earlier session, as entered; both start where entered. */
      earlier: WallTime;
      later: WallTime;
      /** How far the clocks jump between them, from the zone's own offsets. */
      shiftMinutes: number;
      /** Where the later session starts. */
      at: Date;
    };

export interface PatternProjection {
  starts: Date[];
  collisions: PatternCollision[];
}

export interface ProjectOptions {
  count: number;
  /** Session length; two sessions collide when their windows overlap. */
  sessionMinutes?: number;
  /** Starts before this are skipped rather than counted. */
  notBeforeMs?: number;
  /** Starts the host moved or skipped, which no longer stand in another's way. */
  changedMs?: { has: (startMs: number) => boolean };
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
  { count, sessionMinutes = 30, notBeforeMs = 0, changedMs }: ProjectOptions,
): PatternProjection {
  const [y, m, d] = pattern.startDate.split("-").map(Number);
  const sessionMs = sessionMinutes * 60_000;
  const starts: Date[] = [];
  const collisions: PatternCollision[] = [];
  type Resolved = {
    offset: number;
    date: string;
    entered: number;
    start: Date;
  };
  const held: Resolved[] = [];
  const enteredAt = (s: Resolved): WallTime => ({
    date: s.date,
    time: timeLabel(s.entered),
  });
  const landedAt = (s: Resolved): WallTime => ({
    date: formatInViewerZone(s.start, pattern.zone, "yyyy-MM-dd"),
    time: formatInViewerZone(s.start, pattern.zone, "HH:mm"),
  });
  const sameWall = (a: WallTime, b: WallTime) =>
    a.date === b.date && a.time === b.time;

  const offsetAt = (at: Date) => zoneOffsetMinutes(pattern.zone, at);
  const collisionOf = (held: Resolved, next: Resolved): PatternCollision => {
    const moved = [next, held].find(
      (s) => !sameWall(landedAt(s), enteredAt(s)),
    );
    if (moved) {
      return {
        kind: "moved",
        moved: enteredAt(moved),
        lands: landedAt(moved),
        other: enteredAt(moved === next ? held : next),
        shiftMinutes:
          offsetAt(moved.start) -
          offsetAt(new Date(moved.start.getTime() - 24 * 60 * 60_000)),
        at: moved.start,
      };
    }
    const [earlier, later] =
      held.start.getTime() <= next.start.getTime()
        ? [held, next]
        : [next, held];
    return {
      kind: "shortened",
      earlier: enteredAt(earlier),
      later: enteredAt(later),
      shiftMinutes: offsetAt(later.start) - offsetAt(earlier.start),
      at: later.start,
    };
  };

  const take = (session: Resolved) => {
    if (starts.length >= count) return;
    const ms = session.start.getTime();
    // The allocator holds only whole UTC half-hours.
    if (ms % ATOM_MS !== 0) return;
    if (ms < notBeforeMs) return;
    // Apart on the wall clock, overlapping once resolved: only a clock change does that.
    const runsInto = held.find(
      (other) =>
        Math.abs(
          (other.offset - session.offset) * 24 * 60 +
            other.entered -
            session.entered,
        ) >= sessionMinutes &&
        Math.abs(other.start.getTime() - ms) < sessionMs &&
        // Two at one instant share their change, so it cannot part them.
        (other.start.getTime() === ms ||
          !(changedMs?.has(ms) || changedMs?.has(other.start.getTime()))),
    );
    if (runsInto) {
      collisions.push(collisionOf(runsInto, session));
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
        date: calendarDateKey(day),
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

/**
 * "Sat, 27 Mar, 11:30 pm": a wall date and time in the scheduler's own format.
 * Printed at the UTC instant with those fields, so a time the clocks skip still
 * has a label and an existing one reads exactly as the preview list prints it.
 */
function wallLabel({ date, time }: WallTime): string {
  return formatDateTimeLabel(new Date(`${date}T${time}:00Z`), { zone: "UTC" });
}

/** "2:30 am" for a wall time, by the same rule. */
function wallClockLabel({ date, time }: WallTime): string {
  return formatClockTime(new Date(`${date}T${time}:00Z`), { zone: "UTC" });
}

/** "an hour" for a 60-minute jump, else "30 minutes". */
function jumpWords(minutes: number): string {
  return minutes === 60 ? "an hour" : `${minutes} minutes`;
}

/** What the host reads for a collision: the dates, both times, and why. */
export function patternCollisionCopy(collision: PatternCollision): string {
  if (collision.kind === "shortened") {
    return `The clocks skip ${jumpWords(collision.shiftMinutes)} between the ${wallLabel(collision.earlier)} session and the ${wallLabel(collision.later)} session, so they are closer together than they look and overlap. Change one of the two times.`;
  }
  const { moved, lands, other } = collision;
  if (moved.date === lands.date && other.date === lands.date) {
    const day = formatDayLabel(new Date(`${lands.date}T12:00:00Z`), {
      zone: "UTC",
    });
    const from = wallClockLabel(moved);
    return `On ${day} the clocks go forward ${jumpWords(collision.shiftMinutes)}, so ${from} doesn't exist that day: the ${from} session would move to ${wallClockLabel(lands)} and run into the ${wallClockLabel(other)} session. Change one of the two times.`;
  }
  return `The clock change moves the ${wallLabel(moved)} session to ${wallLabel(lands)}, where it overlaps the ${wallLabel(other)} session. Change one of the two times.`;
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
