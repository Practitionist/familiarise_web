/**
 * The `from` and `to` of a back-office list: calendar days in India time, both
 * inclusive, typed as `YYYY-MM-DD`. Client-safe: no Prisma.
 */

import { z } from "zod";

import {
  istDateKey,
  istDayStart,
  istDayStartOfKey,
  istMonthStart,
  nextMonthStart,
} from "@/lib/compliance/ist-period";

// India has no daylight saving, so the next IST midnight is always 24 hours on.
const DAY_MS = 24 * 60 * 60 * 1000;

const dayKey = z
  .string()
  .refine((value) => istDayStartOfKey(value) !== null, "Not a calendar day");

/** Spread into a list route's query schema; a day that is not a real date fails the parse. */
export const listDateRangeShape = {
  from: dayKey.optional(),
  to: dayKey.optional(),
};

export interface ListDateRange {
  from?: string;
  to?: string;
}

/** The instants a day range covers: from 00:00 IST of `from` to just before 00:00 IST after `to`. */
export interface InstantRange {
  gte?: Date;
  lt?: Date;
}

/** Undefined when neither day is set, so a caller adds no date filter at all. */
export function istDayRange({
  from,
  to,
}: ListDateRange): InstantRange | undefined {
  const start = from ? istDayStartOfKey(from) : null;
  const lastDay = to ? istDayStartOfKey(to) : null;
  if (!start && !lastDay) return undefined;
  return {
    ...(start ? { gte: start } : {}),
    ...(lastDay ? { lt: new Date(lastDay.getTime() + DAY_MS) } : {}),
  };
}

/** The instant an India day typed as `YYYY-MM-DD` ends, 00:00 IST the next day; null when it is not a real date. */
export function istDayEnd(day: string): Date | null {
  return istDayRange({ to: day.trim() })?.lt ?? null;
}

/** The whole India day holding `now`: what `from` and `to` both set to that day cover. */
export function istDayOf(now: Date): Required<InstantRange> {
  const gte = istDayStart(now);
  return { gte, lt: new Date(gte.getTime() + DAY_MS) };
}

/** One India calendar month typed as `YYYY-MM`; a month that is not a real one fails the parse. */
export const listMonthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Not a calendar month");

/** The instants a month covers: from 00:00 IST on its first day to just before 00:00 IST on the next month's. */
export function istMonthRange(month: string): Required<InstantRange> {
  const gte = istMonthStart(month);
  return { gte, lt: nextMonthStart(gte) };
}

/** `month` as a list page's URL carries it; an unset or malformed one is dropped. */
export function readListMonth(value: string | null): string | undefined {
  return value && listMonthSchema.safeParse(value).success ? value : undefined;
}

/** Today in India as `YYYY-MM-DD`, the value a "today" link carries in `from` and `to`. */
export function todayIstKey(now: Date = new Date()): string {
  return istDateKey(now);
}

/** `from` and `to` as a list page's URL carries them; an unset or malformed side is dropped. */
export function readListDateRange(filters: {
  from: string | null;
  to: string | null;
}): ListDateRange {
  const day = (value: string | null) =>
    value && dayKey.safeParse(value).success ? value : undefined;
  return { from: day(filters.from), to: day(filters.to) };
}
