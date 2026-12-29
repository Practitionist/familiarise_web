import { cellInstant } from "@/lib/time/grid-zone";
import { localTimesCrossMidnight } from "@/utils/schedule/overnight";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";

export const DAYS_OF_WEEK = [
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
  "SUNDAY",
] as const;

export type DayOfWeek = (typeof DAYS_OF_WEEK)[number];

// #503 item 2 — canonical rule lives in utils/schedule/overnight.ts.
export const isOvernight = (startTime: string, endTime: string): boolean =>
  localTimesCrossMidnight(startTime, endTime);

export const formatDayDisplay = (day: DayOfWeek): string => {
  return day.charAt(0) + day.slice(1).toLowerCase();
};

export const getDaysInMonth = (date: Date): number => {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
};

/** `timeZone` is the zone to print in; left out, it is the zone of the device. */
export const formatTime = (
  utcTimeString: string,
  format: "12h" | "24h" = "12h",
  timeZone?: string,
): string => {
  try {
    // Handle empty string
    if (!utcTimeString) return "";

    const date = new Date(utcTimeString);

    // Check if date is valid
    if (isNaN(date.getTime())) {
      return "";
    }

    return date.toLocaleTimeString("en-US", {
      hour12: format === "12h",
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
    });
  } catch (error) {
    console.error("Error formatting time:", error);
    return utcTimeString;
  }
};

/** `timeZone` is the zone to print in; left out, it is the zone of the device. */
export const formatDate = (
  utcTimeString: string,
  includeWeekday: boolean = true,
  timeZone?: string,
): string => {
  try {
    // Handle empty string
    if (!utcTimeString) return "";

    const date = new Date(utcTimeString);

    // Check if date is valid
    if (isNaN(date.getTime())) {
      return "";
    }

    return date.toLocaleDateString("en-US", {
      weekday: includeWeekday ? "long" : undefined,
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone,
    });
  } catch (error) {
    console.error("Error formatting date:", error);
    return utcTimeString;
  }
};

// Timezone-aware utility functions for consistent slot handling
export const convertUtcToTimezone = (
  utcTimeString: string,
  timezone: string = "UTC",
): string => {
  try {
    if (!utcTimeString) return "";

    const date = new Date(utcTimeString);
    if (isNaN(date.getTime())) return "";

    const wall = ScheduleCalculationService.wallClock(date, timezone);
    return `${String(wall.hour).padStart(2, "0")}:${String(wall.minute).padStart(2, "0")}`;
  } catch (error) {
    console.error("Error converting UTC to timezone:", error);
    return "";
  }
};

/** The instant of a wall time in `timezone`; "" when the date or time can't be read. */
const wallTimeToUtc = (
  timeStr: string,
  dateStr: string,
  timezone: string,
): string => {
  if (isNaN(Date.parse(`${dateStr}T${timeStr}:00Z`))) return "";
  const [hour, minute] = timeStr.split(":").map(Number);
  const day = new Date(`${dateStr}T12:00:00`);
  return cellInstant(day, hour, minute, timezone).toISOString();
};

export const convertTimezoneToUtc = (
  timeStr: string,
  dateStr: string,
  timezone: string = "UTC",
): string => {
  try {
    if (!timeStr || !dateStr) return "";

    // Never `new Date(date + time)`: it reads the wall time on this machine's own
    // clock, which skips an hour on its change day. An unusable zone throws into the catch.
    return wallTimeToUtc(timeStr, dateStr, timezone);
  } catch (error) {
    console.error("Error converting timezone to UTC:", error);
    return "";
  }
};

/**
 * The calendar day after a `YYYY-MM-DD` key.
 *
 * UTC fields, deliberately. `new Date("2026-09-20")` is a UTC midnight (the
 * date-only form is defined as UTC), so incrementing a LOCAL field off it
 * returned the same string on every host at or behind UTC — the local day was
 * already the day before — and an overnight end was stamped on its own start's
 * date. Advancing the key as a calendar date leaves no host in it.
 */
const nextDateStr = (dateStr: string): string => {
  const date = new Date(`${dateStr}T00:00:00Z`);
  if (isNaN(date.getTime())) return dateStr;
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().split("T")[0];
};

// Enhanced version that handles overnight slots for weekly schedules
export const convertTimezoneToUtcWithOvernight = (
  timeStr: string,
  dateStr: string,
  timezone: string = "UTC",
  isEndTime: boolean = false,
  startTimeStr?: string,
): string => {
  try {
    if (!timeStr || !dateStr) return "";

    // One zone-agnostic path, for the same reason as `convertTimezoneToUtc`
    // above. This used to fork on `timezone === "UTC"` and BOTH forks carried
    // the same overnight detection, so the fork bought nothing and doubled the
    // ways the answer could drift.
    let workingDate = dateStr;

    // If this is an end time and we have a start time, check for overnight
    if (isEndTime && startTimeStr) {
      const [startHour, startMinute] = startTimeStr.split(":").map(Number);
      const [endHour, endMinute] = timeStr.split(":").map(Number);

      const startMinutes = startHour * 60 + startMinute;
      const endMinutes = endHour * 60 + endMinute;

      // If end time is before start time, it's an overnight slot
      if (endMinutes < startMinutes) {
        workingDate = nextDateStr(dateStr);
      }
    }

    return wallTimeToUtc(timeStr, workingDate, timezone);
  } catch (error) {
    console.error("Error converting timezone to UTC with overnight:", error);
    return "";
  }
};

// Utility function to convert time string to minutes for sorting
export const timeToMinutes = (timeString: string): number => {
  try {
    if (!timeString) return 0;
    const [hours, minutes] = timeString.split(":").map(Number);
    return hours * 60 + minutes;
  } catch (error) {
    console.error("Error converting time to minutes:", error);
    return 0;
  }
};

// Sort slots chronologically by start time
export const sortSlotsByTime = <T extends { startTime: string }>(
  slots: T[],
): T[] => {
  return slots.sort(
    (a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime),
  );
};
