/**
 * One instant printed in one named zone, for surfaces that both operators and
 * customers see (support). India time goes through the operator helper, which
 * names it IST; any other zone goes through `display.ts` (Intl only) and is
 * named too, so a time is never read in the wrong zone. Pure.
 */

import {
  formatDateLabel,
  formatDayLabel,
  gridClock,
  type DisplayOpts,
} from "./display";
import {
  formatOperatorInstant,
  formatUtcInstant,
  OPERATOR_ZONE,
} from "./operator-zone";
import { canonicalZone, UTC_ZONE, zoneLabel } from "./viewer-zone";

export type ClockInstant = Date | string | number;

export interface ZoneClock {
  zone: string;
  /** "24 Sept 2026, 2:00 pm" (IST and UTC say so). */
  dateTime: (at: ClockInstant) => string;
  /** "24 Sept 2026". */
  date: (at: ClockInstant) => string;
  /** "2:00 pm" (IST and UTC say so). */
  time: (at: ClockInstant) => string;
  /** "24 Sept": the day and month alone. */
  dayMonth: (at: ClockInstant) => string;
  /** The calendar day of an instant in this zone, "2026-09-24", for same-day tests. */
  dayKey: (at: ClockInstant) => string;
  /** The exact UTC reading for a hover, on the operator clock only (D3); null elsewhere. */
  exactTitle: (at: ClockInstant) => string | null;
}

const EMPTY = "—";

function toDate(at: ClockInstant): Date | null {
  const date = at instanceof Date ? at : new Date(at);
  return Number.isNaN(date.getTime()) ? null : date;
}

const guard =
  (format: (date: Date) => string) =>
  (at: ClockInstant): string => {
    const date = toDate(at);
    return date ? format(date) : EMPTY;
  };

/** "24 Sept 2026, 2:00 pm IST": a dated record keeps its year and names its zone. */
export function datedStamp(at: ClockInstant, zone: string): string {
  const date = toDate(at);
  if (!date) return EMPTY;
  const canonical = canonicalZone(zone);
  return `${formatDateLabel(date, { zone: canonical })}, ${gridClock(date, canonical)} ${zoneLabel(date, canonical)}`;
}

/** The clock for `zone`; every time names its zone (IST, UTC, PST…). */
export function zoneClock(zone: string): ZoneClock {
  const canonical = canonicalZone(zone);
  const opts: DisplayOpts = { zone: canonical };
  const dayKeyFormat = new Intl.DateTimeFormat("en-CA", {
    timeZone: canonical,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const dayMonthFormat = new Intl.DateTimeFormat("en-IN", {
    timeZone: canonical,
    day: "numeric",
    month: "short",
  });
  const dayKey = guard((d) => dayKeyFormat.format(d));
  const dayMonth = guard((d) => dayMonthFormat.format(d));
  if (canonical === OPERATOR_ZONE) {
    return {
      zone: canonical,
      dateTime: (at) => formatOperatorInstant(at, "dateTime"),
      date: (at) => formatOperatorInstant(at, "date"),
      time: (at) => formatOperatorInstant(at, "time"),
      dayMonth,
      dayKey,
      exactTitle: (at) => formatUtcInstant(at),
    };
  }
  // Every customer time names its zone, as of that instant (PST and PDT differ).
  const suffix = (d: Date) =>
    canonical === UTC_ZONE ? " UTC" : ` ${zoneLabel(d, canonical)}`;
  return {
    zone: canonical,
    dateTime: guard(
      (d) =>
        `${formatDayLabel(d, opts)}, ${gridClock(d, canonical)}${suffix(d)}`,
    ),
    date: guard((d) => formatDateLabel(d, opts)),
    time: guard((d) => `${gridClock(d, canonical)}${suffix(d)}`),
    dayMonth,
    dayKey,
    exactTitle: () => null,
  };
}
