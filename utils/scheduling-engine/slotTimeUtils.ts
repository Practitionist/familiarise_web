/**
 * Utility functions for converting between Int (minutes since midnight UTC)
 * and human-readable time representations.
 *
 * Used by AvailabilityWindowWeekly which stores availability times as
 * Int (0-1439) instead of DateTime, eliminating timezone confusion.
 *
 * FIX Issue #6 from Architecture Review (#446):
 * The old DateTime @db.Timestamptz() fields were anchored to 1970-01-05
 * with only the time portion being meaningful. These utilities support
 * the new Int-based representation.
 */

import { reportSentryError } from "@/lib/observability/report";
import { DayOfWeek } from "@prisma/client";
import { isNextDayOfWeek } from "@/utils/schedule/overnight";
import {
  DAY_INDEX,
  weeklyRowLocalDurationMinutes,
  type WeeklyRowLocalColumns,
} from "@/utils/schedule/weekly-projection";

/** 24 hours expressed in milliseconds */
export const TWENTY_FOUR_HOURS_IN_MS = 24 * 60 * 60 * 1000;

/**
 * Convert minutes-since-midnight-UTC to "HH:MM" string
 * @param minutes - Minutes since midnight (0-1439)
 * @returns Formatted time string e.g. "09:30"
 */
export function minutesToTimeString(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return `${hours.toString().padStart(2, "0")}:${mins.toString().padStart(2, "0")}`;
}

/**
 * Convert "HH:MM" string to minutes-since-midnight
 * @param timeStr - Time string in "HH:MM" format
 * @returns Minutes since midnight (0-1439)
 */
export function timeStringToMinutes(timeStr: string): number {
  const [hours, mins] = timeStr.split(":").map(Number);
  return hours * 60 + mins;
}

/**
 * Convert minute-of-day UTC to a concrete Date on a given reference date.
 * Used when the calendar needs to plot weekly availability slots on specific dates.
 *
 * @param minuteUtc - Minutes since midnight UTC (0-1439)
 * @param referenceDate - The date to use as the base (time portion is overwritten)
 * @returns Date object with UTC time set to the specified minutes
 */
export function minuteUtcToDate(minuteUtc: number, referenceDate: Date): Date {
  const result = new Date(referenceDate);
  result.setUTCHours(Math.floor(minuteUtc / 60), minuteUtc % 60, 0, 0);
  return result;
}

/**
 * Map DayOfWeek enum string to JS getUTCDay() index (Sunday=0 ... Saturday=6)
 *
 * Shared constant used by the allocator (lib/booking/allocation) and ScheduleValidationService
 * to convert Prisma DayOfWeek enum values to numeric day indices.
 */
export const DAY_OF_WEEK_TO_INDEX: Record<string, number> = {
  SUNDAY: 0,
  MONDAY: 1,
  TUESDAY: 2,
  WEDNESDAY: 3,
  THURSDAY: 4,
  FRIDAY: 5,
  SATURDAY: 6,
};

/**
 * Extract minutes-since-midnight from a Date object (UTC)
 * Useful when converting from Date-based slot representations.
 *
 * @param date - Date to extract time from
 * @returns Minutes since midnight UTC (0-1439)
 */
export function dateToMinuteUtc(date: Date): number {
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

// #503 item 2 — canonical impl lives in utils/schedule/overnight.ts;
// re-exported here for existing callers.
export { isNextDayOfWeek };

/**
 * Validate time ordering for weekly slots, accounting for overnight (cross-midnight) slots.
 * Same-day: startTimeUtc must be < endTimeUtc.
 * Overnight (startDay !== endDay): endDay must be exactly the next day; startTimeUtc CAN be > endTimeUtc.
 *
 * @returns null if valid, or an error message string if invalid
 */
export function validateWeeklySlotTimeOrder(
  startDay: DayOfWeek,
  endDay: DayOfWeek,
  startTimeUtc: number,
  endTimeUtc: number,
): string | null {
  if (startDay === endDay) {
    if (startTimeUtc >= endTimeUtc) {
      return "Start time must be before end time for same-day slots";
    }
  } else {
    if (!isNextDayOfWeek(startDay, endDay)) {
      return "For overnight slots, endDay must be the day after startDay";
    }
    // Overnight slots must actually cross midnight: startTimeUtc > endTimeUtc
    // e.g., Mon 22:00 (1320) → Tue 02:00 (120): 1320 > 120 ✓
    // Reject: Mon 02:00 (120) → Tue 22:00 (1320): would be >24h, not a real overnight slot
    if (startTimeUtc <= endTimeUtc) {
      return "Overnight slots must cross midnight (start time must be later in the day than end time)";
    }
  }
  return null;
}

type LocalWeekWindow = Pick<
  WeeklyRowLocalColumns,
  "localStartDay" | "localEndDay" | "localStartMinutes" | "localEndMinutes"
>;

/**
 * Whether two weekly rows of the same schedule overlap, compared on their
 * local week timeline [0, 10080) where an overnight row wraps past Saturday.
 */
export function slotsOverlap(a: LocalWeekWindow, b: LocalWeekWindow): boolean {
  const MINUTES_PER_WEEK = 7 * 1440;
  const toWeekRanges = (s: LocalWeekWindow): Array<[number, number]> => {
    const startDayIdx = DAY_INDEX[s.localStartDay];
    if (startDayIdx === undefined) return [];
    const duration = weeklyRowLocalDurationMinutes(s);
    if (duration <= 0) return [];
    const startMin = startDayIdx * 1440 + s.localStartMinutes;
    const endMin = startMin + duration;
    if (endMin <= MINUTES_PER_WEEK) {
      return [[startMin, endMin]];
    }
    return [
      [startMin, MINUTES_PER_WEEK],
      [0, endMin - MINUTES_PER_WEEK],
    ];
  };

  const rangesA = toWeekRanges(a);
  const rangesB = toWeekRanges(b);

  for (const [startA, endA] of rangesA) {
    for (const [startB, endB] of rangesB) {
      if (startA < endB && startB < endA) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Compute the UTC offset in minutes for a given IANA timezone string.
 * Returns the offset such that: localTime = utcTime + offsetMinutes.
 * e.g. "Asia/Kolkata" → 330, "America/New_York" (EST) → -300.
 * Returns 0 on invalid or unrecognised timezone strings.
 *
 * #503 item 1 — Intl longOffset replaces the old toLocaleString
 * string-parsing heuristic, which drifted around DST transitions. The
 * offset token ("GMT-05:00") is machine-formatted, exact at the given
 * instant even on transition boundaries (date-fns-tz's getTimezoneOffset
 * was rejected: it resolves at calendar-day granularity near transitions).
 * `at` pins the instant so DST-boundary behaviour is testable; the
 * 0-on-invalid and ±840 clamp contracts are preserved for callers.
 */
export function getTimezoneOffsetMinutes(
  timezone: string,
  at: Date = new Date(),
): number {
  try {
    const token = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "longOffset",
    })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    const m = token ? /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(token) : null;
    if (!m || !m[1]) return 0; // unparseable, or plain "GMT" (UTC)
    const sign = m[1] === "-" ? -1 : 1;
    const offset = sign * (Number(m[2]) * 60 + Number(m[3]));
    // Clamp to valid UTC offset range (UTC-14 to UTC+14 = -840 to +840 minutes)
    if (offset < -840 || offset > 840) {
      console.warn(
        `Computed UTC offset ${offset} for "${timezone}" is out of valid range, defaulting to 0`,
      );
      return 0;
    }
    return offset;
  } catch (error) {
    // An unresolvable IANA zone falling back to 0 is a modelled answer
    // (documented contract above), not a fault. Safe to report here: every
    // caller in the codebase invokes this once per request (timezone
    // resolution), never per slot candidate in a scan loop, so this can't
    // fan out into per-candidate volume.
    reportSentryError(error, {
      subsystem: "scheduling",
      op: "schedule-validation",
      expected: true,
      extra: { timezone },
    });
    return 0;
  }
}
