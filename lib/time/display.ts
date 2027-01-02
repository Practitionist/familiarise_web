/**
 * Locale-derived clock and date labels for the scheduling surfaces (#1703 F3).
 *
 * Everything here goes through `Intl.DateTimeFormat` ("7:30 pm", "Thu 24 Sep")
 * with no 12/24-hour toggle. Pure: nothing reads `new Date()`, `zone` decides
 * the wall clock and `DISPLAY_LOCALE` the wording, so the server and the
 * browser print the same string.
 */

import { repeatsClock, zoneLabel } from "./viewer-zone";

/**
 * #1527 QA — the runtime locale differs between Netlify (en-US: "Thu, Sep 24")
 * and the browser (en-IN: "Thu, 24 Sept"), a hydration mismatch (#418) on
 * every server-rendered label, so the default is fixed. Tests pass their own.
 */
export const DISPLAY_LOCALE = "en-IN";

export interface DisplayOpts {
  locale?: string;
  zone?: string;
}

function formatter(
  options: Intl.DateTimeFormatOptions,
  opts: DisplayOpts = {},
): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(opts.locale ?? DISPLAY_LOCALE, {
    ...options,
    ...(opts.zone ? { timeZone: opts.zone } : {}),
  });
}

function bareClock(date: Date, opts?: DisplayOpts): string {
  return formatter({ hour: "numeric", minute: "2-digit" }, opts).format(date);
}

/** The clock alone, for a caller that names the zone itself. */
export function gridClock(date: Date, zone: string): string {
  return bareClock(date, { zone });
}

/**
 * "7:30 pm" (en-IN), "19:30" (en-GB), "7:30 PM" (en-US). In a named zone, a time
 * the clocks repeat that night says which one it is: "1:30 am EST".
 */
export function formatClockTime(date: Date, opts?: DisplayOpts): string {
  const clock = bareClock(date, opts);
  return opts?.zone && repeatsClock(date, opts.zone)
    ? `${clock} ${zoneLabel(date, opts.zone)}`
    : clock;
}

/** "Thu 24 Sep". */
export function formatDayLabel(date: Date, opts?: DisplayOpts): string {
  return formatter(
    { weekday: "short", day: "numeric", month: "short" },
    opts,
  ).format(date);
}

/** "Thu 24 Sep, 2:00 pm". */
export function formatDateTimeLabel(date: Date, opts?: DisplayOpts): string {
  return `${formatDayLabel(date, opts)}, ${formatClockTime(date, opts)}`;
}

/** "Thu 24 Sep, 2:00 pm IST": the zone once, also on a time the clocks repeat. */
export function formatZonedDateTime(date: Date, zone: string): string {
  return `${formatDayLabel(date, { zone })}, ${gridClock(date, zone)} ${zoneLabel(date, zone)}`;
}

/** "Thu" — the weekday over a grid column. */
export function formatWeekdayShort(date: Date, opts?: DisplayOpts): string {
  return formatter({ weekday: "short" }, opts).format(date);
}

/** "22" — the day number under a weekday header. */
export function formatDayOfMonth(date: Date, opts?: DisplayOpts): string {
  return formatter({ day: "numeric" }, opts).format(date);
}

/** "September 2026". */
export function formatMonthLabel(date: Date, opts?: DisplayOpts): string {
  return formatter({ month: "long", year: "numeric" }, opts).format(date);
}

/** "24 Sep 2026". */
export function formatDateLabel(date: Date, opts?: DisplayOpts): string {
  return formatter(
    { day: "numeric", month: "short", year: "numeric" },
    opts,
  ).format(date);
}

/** "22 Sep – 28 Sep 2026" for a week header; both ends in one zone. */
export function formatDateRangeLabel(
  from: Date,
  to: Date,
  opts?: DisplayOpts,
): string {
  const short = formatter({ day: "numeric", month: "short" }, opts);
  return `${short.format(from)} – ${formatDateLabel(to, opts)}`;
}
