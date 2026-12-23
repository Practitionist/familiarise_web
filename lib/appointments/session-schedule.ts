/**
 * The shape of a booking's schedule as the detail page draws it: sessions in
 * start order, split into past and upcoming, grouped into weeks of the
 * viewer's calendar, with the facts a reader would otherwise have to work out
 * (empty weeks, short weeks, two sessions on one day, mixed lengths).
 *
 * Pure and zone-explicit: every calendar question is answered in `zone`, so a
 * server render and the browser agree and a week never splits at the
 * runtime's midnight.
 */

import { formatInTimeZone } from "date-fns-tz";

import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { dayStartInstant } from "@/lib/time/grid-zone";

const DAY_MS = 86_400_000;

export interface ScheduleSessionInput {
  key: string;
  startsAt: Date;
  endsAt: Date;
  /** The session's stored number, which a class is named by; absent, the session is numbered by its place. */
  storedNumber?: number;
}

export interface ScheduleSession<T extends ScheduleSessionInput> {
  session: T;
  /** The stored number when the session carries one, else its 1-based position in the list. */
  number: number;
  /** `yyyy-MM-dd` in the zone. */
  localDay: string;
  minutes: number;
  /** Another session in the list starts on the same local day. */
  sharesDay: boolean;
}

export interface ScheduleWeek<T extends ScheduleSessionInput> {
  /** 1-based, counted from the plan's start, or from the first session's local day without one. */
  week: number;
  /** Local `yyyy-MM-dd` of the week's first and last day. */
  firstDay: string;
  lastDay: string;
  sessions: ScheduleSession<T>[];
  /** Sessions that count toward the week (a cancelled one is listed, not counted). */
  counted: number;
  /** Fewer counted sessions than the plan's weekly count (only when one is given). */
  short: boolean;
}

export interface ScheduleModel<T extends ScheduleSessionInput> {
  sessions: ScheduleSession<T>[];
  /** Weeks up to the last session, empty weeks included. */
  weeks: ScheduleWeek<T>[];
  /** Session lengths differ, so each row names its own length. */
  mixedLengths: boolean;
  /** More than one week holds sessions, so grouping by week helps. */
  multiWeek: boolean;
}

/** Whole days between two local `yyyy-MM-dd` strings (b − a). */
function dayDiff(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS,
  );
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** The first instant of a local `yyyy-MM-dd` in `zone`. */
function dayStart(day: string, zone: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  // A local-noon date names the calendar day; dayStartInstant reads its fields.
  return dayStartInstant(new Date(y, m - 1, d, 12), zone);
}

export function buildScheduleModel<T extends ScheduleSessionInput>(
  input: readonly T[],
  zone: string,
  opts: {
    sessionsPerWeek?: number | null;
    /** Whether a session counts toward its week; all do when omitted. */
    counts?: (session: T) => boolean;
    /** A mentorship's fixed weeks: cut from the plan's start in the plan's own zone. */
    planWeeks?: { startsAt: Date; zone: string } | null;
  } = {},
): ScheduleModel<T> {
  const sorted = [...input].sort(
    (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
  );
  const days = sorted.map((s) =>
    formatInTimeZone(s.startsAt, zone, "yyyy-MM-dd"),
  );
  const perDay = new Map<string, number>();
  for (const d of days) perDay.set(d, (perDay.get(d) ?? 0) + 1);

  const sessions = sorted.map((session, i) => ({
    session,
    number: session.storedNumber ?? i + 1,
    localDay: days[i],
    minutes: Math.round(
      (session.endsAt.getTime() - session.startsAt.getTime()) / 60_000,
    ),
    sharesDay: (perDay.get(days[i]) ?? 0) > 1,
  }));

  const weeks: ScheduleWeek<T>[] = [];
  if (sessions.length > 0) {
    const plan = opts.planWeeks;
    const first = plan
      ? formatInTimeZone(plan.startsAt, plan.zone, "yyyy-MM-dd")
      : sessions[0].localDay;
    const weekIndexOf = (s: ScheduleSession<T>) => {
      const day = plan
        ? formatInTimeZone(s.session.startsAt, plan.zone, "yyyy-MM-dd")
        : s.localDay;
      return Math.max(0, Math.floor(dayDiff(first, day) / 7));
    };
    // The viewer's dates of the week's first and last instant, so a range
    // always covers the days printed on its rows.
    const rangeOf = (from: string) =>
      plan
        ? {
            firstDay: formatInTimeZone(
              dayStart(from, plan.zone),
              zone,
              "yyyy-MM-dd",
            ),
            lastDay: formatInTimeZone(
              new Date(dayStart(addDays(from, 7), plan.zone).getTime() - 1),
              zone,
              "yyyy-MM-dd",
            ),
          }
        : { firstDay: from, lastDay: addDays(from, 6) };
    const lastWeek = weekIndexOf(sessions[sessions.length - 1]) + 1;
    for (let w = 1; w <= lastWeek; w++) {
      weeks.push({
        week: w,
        ...rangeOf(addDays(first, (w - 1) * 7)),
        sessions: [],
        counted: 0,
        short: false,
      });
    }
    for (const s of sessions) {
      const week = weeks[weekIndexOf(s)];
      week.sessions.push(s);
      if (!opts.counts || opts.counts(s.session)) week.counted += 1;
    }
    const perWeek = opts.sessionsPerWeek ?? 0;
    if (perWeek > 0) {
      for (const w of weeks) w.short = w.counted < perWeek;
    }
  }

  return {
    sessions,
    weeks,
    mixedLengths: new Set(sessions.map((s) => s.minutes)).size > 1,
    multiWeek: weeks.filter((w) => w.sessions.length > 0).length > 1,
  };
}

/** Confirmed sessions, across all bookings, that start in the next 7 days or began within the last hour. */
export function sessionsInNextWeek(
  vms: readonly Pick<AppointmentVM, "bucket" | "occurrences">[],
  now: Date,
): number {
  const from = now.getTime() - 60 * 60 * 1000;
  const to = now.getTime() + 7 * DAY_MS;
  return vms
    .filter((vm) => vm.bucket !== "cancelled")
    .flatMap((vm) => vm.occurrences)
    .filter(
      (o) =>
        !o.isTentative &&
        !isDeadOccurrence(o) &&
        o.startsAt.getTime() >= from &&
        o.startsAt.getTime() <= to,
    ).length;
}

/** "16–22 Nov", or "28 Nov – 4 Dec" across a month end. */
export function weekRangeLabel(firstDay: string, lastDay: string): string {
  const a = new Date(`${firstDay}T12:00:00Z`);
  const b = new Date(`${lastDay}T12:00:00Z`);
  const sameMonth = firstDay.slice(0, 7) === lastDay.slice(0, 7);
  return sameMonth
    ? `${formatInTimeZone(a, "UTC", "d")}–${formatInTimeZone(b, "UTC", "d MMM")}`
    : `${formatInTimeZone(a, "UTC", "d MMM")} – ${formatInTimeZone(b, "UTC", "d MMM")}`;
}

/** "60 min", "1 h 30 min", "2 h". */
export function lengthLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}
