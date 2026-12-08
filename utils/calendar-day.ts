/**
 * Readers for calendar-day fields, which hold the day as UTC midnight (a plain
 * timestamp today, a DATE after the cutover). Read the UTC components, never the
 * viewer's local ones, and compare days with today's IST date.
 */
import { istDateKey } from "@/lib/compliance/ist-period";

type CalendarDayValue = Date | string;

/** The stored day as `YYYY-MM-DD`. */
export const calendarDayKey = (value: CalendarDayValue): string =>
  new Date(value).toISOString().slice(0, 10);

/** The stored day in the given locale and fields, read in UTC. */
export function formatCalendarDay(
  value: CalendarDayValue,
  locale: string,
  options: Omit<Intl.DateTimeFormatOptions, "timeZone">,
): string {
  return new Date(value).toLocaleDateString(locale, {
    ...options,
    timeZone: "UTC",
  });
}

/** `Jan 2020`, the month-and-year label profile pages show. */
export const formatCalendarMonthYear = (value: CalendarDayValue): string =>
  formatCalendarDay(value, "en-US", { month: "short", year: "numeric" });

/** The stored day's year. */
export const calendarYear = (value: CalendarDayValue): number =>
  new Date(value).getUTCFullYear();

/** True once the stored day has ended in India: a last day stays current all day. */
export const isPastCalendarDay = (
  value: CalendarDayValue,
  now: Date = new Date(),
): boolean => calendarDayKey(value) < istDateKey(now);
