/**
 * The one spelling of a time range. Where one wall clock could mean two instants
 * (a range across a clock change, an end inside the repeated hour) both ends name
 * their zone, and an end on another local day carries its date. Pure: the zone decides.
 */

import { formatInViewerZone, repeatsClock, zoneLabel } from "./viewer-zone";
import { gridClock } from "./display";

export interface TimeRangeOpts {
  /** "1:30 AM" on pages, "1:30 am" (the display locale) on grids, "01:30" as the hours editor types it. */
  clock?: "page" | "grid" | "editor";
  /** Names the zone once even when no time is ambiguous. */
  named?: boolean;
}

const pageClock = (at: Date, zone: string) =>
  formatInViewerZone(at, zone, "h:mm a");

const CLOCKS = {
  page: pageClock,
  grid: gridClock,
  editor: (at: Date, zone: string) => formatInViewerZone(at, zone, "HH:mm"),
};

/** Both halves in full, for a line that tones the end down. */
export function timeRangeParts(
  start: Date,
  end: Date,
  zone: string,
  { clock = "page", named = false }: TimeRangeOpts = {},
): { from: string; to: string } {
  const read = CLOCKS[clock];
  const at = (date: Date, pattern: string) =>
    formatInViewerZone(date, zone, pattern);
  const ambiguous =
    at(start, "xxx") !== at(end, "xxx") ||
    repeatsClock(start, zone) ||
    repeatsClock(end, zone);
  const label = (date: Date, shown: boolean) =>
    shown ? ` ${zoneLabel(date, zone)}` : "";
  const nextDay =
    at(start, "yyyy-MM-dd") === at(end, "yyyy-MM-dd")
      ? ""
      : ` (${at(end, "EEE d MMM")})`;
  return {
    from: `${read(start, zone)}${label(start, ambiguous)}`,
    to: `${read(end, zone)}${label(end, ambiguous || named)}${nextDay}`,
  };
}

/**
 * "9:00 – 10:30 AM", "11:30 AM – 12:30 PM", "1:30 AM EDT – 1:30 AM EST",
 * "11:30 PM – 12:30 AM (Mon 21 Dec)". The first half drops a repeated AM or PM.
 */
export function timeRange(
  start: Date,
  end: Date,
  zone: string,
  opts?: TimeRangeOpts,
): string {
  const { from, to } = timeRangeParts(start, end, zone, opts);
  const half = / [AP]M$/.exec(from)?.[0];
  const sameDay = !to.endsWith(")");
  const short =
    half && sameDay && to.includes(half) ? from.slice(0, -half.length) : from;
  return `${short} – ${to}`;
}

/** One time on a page: "1:15 AM", with its zone only when that night has two of them. */
export function clockTime(at: Date, zone: string): string {
  return repeatsClock(at, zone)
    ? `${pageClock(at, zone)} ${zoneLabel(at, zone)}`
    : pageClock(at, zone);
}
