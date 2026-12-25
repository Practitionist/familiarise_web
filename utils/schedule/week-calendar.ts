/**
 * The week calendar's arithmetic, over the editor's own rows: a row is minutes
 * from the start of its day, and an overnight row runs past 1440.
 */
import { DAYS_OF_WEEK, formatDayDisplay } from "@/utils/dateTimeUtils";
import {
  gridSnapNotice,
  normaliseSlotToSchedulingGrid,
} from "@/utils/schedule/formatting";
import {
  MAX_DURATION_MINUTES,
  validateTimeSlot,
} from "@/utils/scheduling-engine/interval-validation";
import { minutesToTimeString } from "@/utils/scheduling-engine/slotTimeUtils";
import type { SlotType, SlotsType } from "@/utils/schedule/types";
import { zoneOffsetMinutesAt } from "@/utils/schedule/weekly-projection";

export const WEEK_DAY_KEYS = DAYS_OF_WEEK.map((day) => day.toLowerCase());
const DAY_MINUTES = 24 * 60;

export const dayName = (dayKey: string): string =>
  formatDayDisplay(DAYS_OF_WEEK[WEEK_DAY_KEYS.indexOf(dayKey)]);

export const nextDayKey = (dayKey: string): string =>
  WEEK_DAY_KEYS[(WEEK_DAY_KEYS.indexOf(dayKey) + 1) % 7];

const previousDayKey = (dayKey: string): string =>
  WEEK_DAY_KEYS[(WEEK_DAY_KEYS.indexOf(dayKey) + 6) % 7];

/** "10:00 pm"; 1440 reads as the midnight it is. */
export function clockLabel(minutes: number): string {
  const inDay = minutes % DAY_MINUTES;
  const hour = Math.floor(inDay / 60);
  const minute = String(inDay % 60).padStart(2, "0");
  return `${hour % 12 || 12}:${minute} ${hour < 12 ? "am" : "pm"}`;
}

const minutesOf = (time: string): number => {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
};

/** A row's start and end; null while it is half typed or marked wrong. */
function rowSpan(slot: SlotType): [number, number] | null {
  if (!slot.isValid || !slot.startTime || !slot.endTime) return null;
  const from = minutesOf(slot.startTime);
  const to = minutesOf(slot.endTime);
  return [from, to <= from ? to + DAY_MINUTES : to];
}

export interface WeekSegment {
  /** The day column it is drawn in. */
  column: string;
  /** The row it draws: its day and its place in that day's list. */
  day: string;
  index: number;
  /** Minutes inside the column, 0 to 1440. */
  from: number;
  to: number;
  /** The part after midnight of the day before. */
  carried: boolean;
  /** Another row holds some of the same time. */
  overlaps: boolean;
}

/** What the calendar draws for the valid weekly rows, column by column. */
export function weekSegments(slots: SlotsType): WeekSegment[] {
  const segments: WeekSegment[] = [];
  for (const day of WEEK_DAY_KEYS) {
    (slots[day] ?? []).forEach((slot, index) => {
      const span = rowSpan(slot);
      if (!span) return;
      const [from, to] = span;
      const row = { day, index, overlaps: false };
      segments.push({
        ...row,
        column: day,
        from,
        to: Math.min(to, DAY_MINUTES),
        carried: false,
      });
      if (to > DAY_MINUTES) {
        segments.push({
          ...row,
          column: nextDayKey(day),
          from: 0,
          to: to - DAY_MINUTES,
          carried: true,
        });
      }
    });
  }
  for (const segment of segments) {
    segment.overlaps = segments.some(
      (other) =>
        other !== segment &&
        other.column === segment.column &&
        other.from < segment.to &&
        segment.from < other.to,
    );
  }
  return segments.sort(
    (a, b) =>
      WEEK_DAY_KEYS.indexOf(a.column) - WEEK_DAY_KEYS.indexOf(b.column) ||
      a.from - b.from,
  );
}

export type AddRangeResult =
  { slots: SlotsType; index: number } | { problem: string };

/**
 * A range dragged onto one day, under the editor's own rules: snapped onto the
 * booking grid, joined with the rows it overlaps or touches when the result is
 * at most 12 hours, and refused where it would overlap.
 */
export function addDayRange(
  slots: SlotsType,
  day: string,
  from: number,
  to: number,
  timezone: string,
): AddRangeResult {
  const typed = {
    startTime: minutesToTimeString(from),
    endTime: minutesToTimeString(to % DAY_MINUTES),
    isValid: true,
  };
  const snapped = normaliseSlotToSchedulingGrid(typed, timezone);
  const [start, end] = rowSpan(snapped) ?? [from, to];

  const eve = previousDayKey(day);
  const carriedIn = (slots[eve] ?? []).some((slot) => {
    const span = rowSpan(slot);
    return span !== null && span[1] - DAY_MINUTES > start;
  });
  if (carriedIn) {
    return {
      problem: `That time is already open from ${dayName(eve)}'s overnight hours.`,
    };
  }

  const rows = slots[day] ?? [];
  const touching = rows.flatMap((slot, index) => {
    const span = rowSpan(slot);
    return span && span[0] <= end && start <= span[1]
      ? [{ index, from: span[0], to: span[1] }]
      : [];
  });
  const joinedFrom = Math.min(start, ...touching.map((row) => row.from));
  const joinedTo = Math.max(end, ...touching.map((row) => row.to));
  // Rows that only meet end to end may stay separate when one row would be too long.
  const overlapping = touching.some((row) => row.from < end && start < row.to);
  const join = joinedTo - joinedFrom <= MAX_DURATION_MINUTES || overlapping;
  const joined = join ? touching.map((row) => row.index) : [];

  const range = {
    startTime: minutesToTimeString((join ? joinedFrom : start) % DAY_MINUTES),
    endTime: minutesToTimeString((join ? joinedTo : end) % DAY_MINUTES),
    isValid: true,
    snapNotice: gridSnapNotice(typed, snapped),
  };
  const kept = rows.filter((_, index) => !joined.includes(index));
  const checked = validateTimeSlot(range, kept);
  if (!checked.isValid) {
    return { problem: checked.errorMessage ?? "That time cannot be added." };
  }

  const index = joined.length > 0 ? Math.min(...joined) : rows.length;
  const next = [...kept.slice(0, index), checked, ...kept.slice(index)];
  return { slots: { ...slots, [day]: next }, index };
}

/** A confirmed session as the calendar marks it. */
export interface BookedTime {
  id: string;
  title: string;
  /** ISO instants. */
  startsAt: string;
  endsAt: string;
}

export interface BookedSegment {
  id: string;
  title: string;
  column: string;
  from: number;
  to: number;
}

/** A session's day column and clock time on the schedule zone's wall. */
function wallTime(instant: Date, timezone: string) {
  const at = instant.getTime();
  // Read through UTC getters, so the browser's own clock changes play no part.
  const wall = new Date(at + zoneOffsetMinutesAt(timezone, at) * 60_000);
  return {
    column: (wall.getUTCDay() + 6) % 7,
    minutes: wall.getUTCHours() * 60 + wall.getUTCMinutes(),
  };
}

export function bookedSegments(
  times: readonly BookedTime[],
  timezone: string,
): BookedSegment[] {
  return times.flatMap(({ id, title, startsAt, endsAt }) => {
    const start = wallTime(new Date(startsAt), timezone);
    const end = wallTime(new Date(endsAt), timezone);
    const length = (Date.parse(endsAt) - Date.parse(startsAt)) / 60_000;
    const column = WEEK_DAY_KEYS[start.column];
    const segment = { id, title, column, from: start.minutes };
    if (start.column === end.column) {
      // The repeated autumn hour can end on an earlier clock time than it began.
      const to =
        end.minutes > start.minutes ? end.minutes : start.minutes + length;
      return [{ ...segment, to }];
    }
    const first = { ...segment, to: DAY_MINUTES };
    if (end.minutes === 0) return [first];
    return [
      first,
      { id, title, column: nextDayKey(column), from: 0, to: end.minutes },
    ];
  });
}
