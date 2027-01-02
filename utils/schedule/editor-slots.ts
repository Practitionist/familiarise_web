import { convertUtcToTimezone, sortSlotsByTime } from "@/utils/dateTimeUtils";
import { minutesToTimeString } from "@/utils/scheduling-engine/slotTimeUtils";
import {
  hasWeeklyRowLocalColumns,
  type NullableWeeklyRowLocalColumns,
} from "@/utils/schedule/weekly-projection";
import {
  isValidTimeRange,
  validateTimeSlot,
} from "@/utils/scheduling-engine/interval-validation";
import type { CalendarMonth, SlotsType } from "@/utils/schedule/types";

/** A weekly row as the editor reads it: its local columns and its UTC day pair. */
export type WeeklyRowForEditor = NullableWeeklyRowLocalColumns & {
  startDay: string;
  endDay: string;
};

/** A custom window as the editor reads it; instants arrive as strings over JSON. */
export interface CustomWindowForEditor {
  startsAt: Date | string;
  endsAt: Date | string;
}

const sortEachDay = (slots: SlotsType): SlotsType => {
  for (const key of Object.keys(slots)) {
    slots[key] = sortSlotsByTime(slots[key]);
  }
  return slots;
};

/**
 * Weekly rows as editable wall-clock slots, read straight from their local
 * columns and grouped by lowercase local day. Rows without local columns are a
 * data error and are left out.
 */
export const weeklyRowsToSlots = (
  rows: readonly WeeklyRowForEditor[] | null | undefined,
): SlotsType => {
  if (!rows?.length) return {};

  const slots: SlotsType = {};
  for (const row of rows) {
    if (!row || !hasWeeklyRowLocalColumns(row)) {
      console.warn("Weekly slot without usable local columns");
      continue;
    }
    const day = row.localStartDay.toLowerCase();
    const startTime = minutesToTimeString(row.localStartMinutes);
    const endTime = minutesToTimeString(row.localEndMinutes);
    if (!isValidTimeRange(startTime, endTime)) {
      console.warn("Invalid time range for weekly slot:", {
        day,
        startTime,
        endTime,
      });
      continue;
    }
    // Keeps the overnight-in-UTC hint when the local times do not show it.
    const isOvernightUTC = row.startDay !== row.endDay && startTime < endTime;
    const daySlots = slots[day] ?? [];
    daySlots.push({
      startTime,
      endTime,
      isValid: true,
      ...(isOvernightUTC ? { isOvernightUTC: true } : {}),
    });
    slots[day] = daySlots;
  }
  return sortEachDay(slots);
};

/** The calendar day `instant` falls on in `zone`: the YYYY-MM-DD key custom dates are grouped under. */
export const customDateKey = (instant: Date, zone: string): string =>
  instant.toLocaleDateString("en-CA", { timeZone: zone });

/** The month `offset` months after the one the YYYY-MM-DD `dateKey` falls in. */
export function calendarMonthAt(
  dateKey: string,
  offset: number,
): CalendarMonth {
  const [year, month] = dateKey.split("-").map(Number);
  const index = year * 12 + (month - 1) + offset;
  return {
    year: Math.floor(index / 12),
    month: (((index % 12) + 12) % 12) + 1,
  };
}

/**
 * A YYYY-MM-DD key as that date at UTC midnight. Calendar cells and their
 * labels are computed and printed from it in UTC, so they never depend on the
 * zone of the device drawing them.
 */
export function plainDate(dateKey: string): Date {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

/** Every day of a calendar month as its YYYY-MM-DD key, in order. */
export function calendarMonthDayKeys({ year, month }: CalendarMonth): string[] {
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prefix = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
  return Array.from(
    { length: days },
    (_, index) => `${prefix}-${String(index + 1).padStart(2, "0")}`,
  );
}

/**
 * Custom windows as editable slots in `zone`, grouped by the YYYY-MM-DD day
 * each one starts on there. A window that does not parse is left out.
 */
export const customWindowsToSlots = (
  windows: readonly CustomWindowForEditor[] | null | undefined,
  zone: string = "UTC",
): SlotsType => {
  if (!windows?.length) return {};

  const slots: SlotsType = {};
  for (const window of windows) {
    try {
      if (!window?.startsAt || !window.endsAt) {
        console.warn("Invalid custom slot data:", window);
        continue;
      }
      const startDate = new Date(window.startsAt);
      const endDate = new Date(window.endsAt);
      if (
        Number.isNaN(startDate.getTime()) ||
        Number.isNaN(endDate.getTime())
      ) {
        console.warn(
          "Invalid date in custom slot:",
          window.startsAt,
          window.endsAt,
        );
        continue;
      }
      const dateString = customDateKey(startDate, zone);
      const startTime = convertUtcToTimezone(startDate.toISOString(), zone);
      const endTime = convertUtcToTimezone(endDate.toISOString(), zone);
      if (!isValidTimeRange(startTime, endTime)) {
        console.warn("Invalid time range for custom slot:", {
          dateString,
          startTime,
          endTime,
        });
        continue;
      }
      const daySlots = slots[dateString] ?? [];
      daySlots.push({ startTime, endTime, isValid: true });
      slots[dateString] = daySlots;
    } catch (error) {
      console.error("Error processing custom slot:", error, window);
    }
  }
  return sortEachDay(slots);
};

/**
 * `slots` with every complete window of `fromDay` copied onto each of `toDays`,
 * replacing whatever those days held. Each copy is validated against its own
 * day; a tail that now overlaps a neighbouring day is left for the whole-week
 * check to report. Nothing changes when the source day has no complete window.
 */
export function copyDayWindows(
  slots: SlotsType,
  fromDay: string,
  toDays: readonly string[],
): SlotsType {
  const source = (slots[fromDay] ?? []).filter(
    (slot) => slot.startTime && slot.endTime,
  );
  const targets = toDays.filter((day) => day !== fromDay);
  if (source.length === 0 || targets.length === 0) return slots;

  const next = { ...slots };
  for (const day of targets) {
    const copies = source.map(({ startTime, endTime }) => ({
      startTime,
      endTime,
      isValid: true,
    }));
    next[day] = copies.map((slot, index) =>
      validateTimeSlot(
        slot,
        copies.filter((_, other) => other !== index),
      ),
    );
  }
  return next;
}
