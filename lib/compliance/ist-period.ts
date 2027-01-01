/**
 * IST reporting-period arithmetic, shared by the monthly compliance exports
 * and the back office's "today" figures.
 *
 * Every statutory period this codebase reports on is a calendar month reckoned
 * in IST, not UTC. A job that computed its window from UTC components would
 * file the first five and a half hours of each month against the wrong period,
 * which is invisible until a return is queried; the outward-supplies register
 * applies the shift through these helpers.
 *
 * Pure module: no Prisma, no environment reads of its own.
 */

/** IST is UTC+5:30. */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * The instant that begins the previous IST calendar month.
 * `now` is injectable so callers can be tested without freezing the clock.
 */
export function previousIstCalendarMonthStart(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  // The shift is needed twice, and only doing it once was the bug (#1370):
  // adding the offset picks the right IST month, subtracting it turns that IST
  // midnight back into the instant a UTC-stored timestamp compares against.
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - 1, 1) - IST_OFFSET_MS,
  );
}

/** The instant that begins the IST calendar day containing `now`. */
export function istDayStart(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) -
      IST_OFFSET_MS,
  );
}

/**
 * The same IST wall-clock time `days` IST calendar days after `instant`. IST keeps no daylight saving,
 * so an IST day is always 24 hours, whatever the host's own time zone does.
 */
export function addIstDays(instant: Date, days: number): Date {
  return new Date(instant.getTime() + days * 24 * 60 * 60 * 1000);
}

/** The exclusive end of the IST calendar month that `monthStart` begins. */
export function nextMonthStart(monthStart: Date): Date {
  // `monthStart` is an IST midnight, so its own UTC components name the day
  // before; read the month in IST for the same reason the start boundary does.
  const ist = new Date(monthStart.getTime() + IST_OFFSET_MS);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 1) - IST_OFFSET_MS,
  );
}

/** The instant that begins the Indian financial year (1 April, IST) containing `now`. */
export function istFinancialYearStart(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const year =
    ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return new Date(Date.UTC(year, 3, 1) - IST_OFFSET_MS);
}

/** The IST calendar date holding `now`, as `YYYY-MM-DD`. */
export function istDateKey(now: Date = new Date()): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * The IST calendar date holding `now` as UTC midnight: the value Prisma reads
 * from and writes to a calendar-day (`DATE`) column.
 */
export function istCalendarDay(now: Date = new Date()): Date {
  return new Date(`${istDateKey(now)}T00:00:00.000Z`);
}

/** The Indian financial year holding `now`, labelled `2026-27`. */
export function istFinancialYearLabel(now: Date = new Date()): string {
  const start = new Date(istFinancialYearStart(now).getTime() + IST_OFFSET_MS);
  const year = start.getUTCFullYear();
  return `${year}-${String(year + 1).slice(2)}`;
}

const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A filing date typed as `YYYY-MM-DD`, kept as that calendar day at UTC midnight;
 * null when it is not a real date or falls after today in IST.
 */
export function istFilingDate(
  value: string,
  now: Date = new Date(),
): Date | null {
  const match = DATE_KEY.exec(value.trim());
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const filed = new Date(Date.UTC(year, month - 1, day));
  // A day past the month's end rolls over; refuse it rather than move it.
  if (filed.toISOString().slice(0, 10) !== value.trim()) return null;
  return value.trim() <= istDateKey(now) ? filed : null;
}

/**
 * 00:00 IST of a day typed as `YYYY-MM-DD`, the instant a date-only term starts
 * or ends at; null when it is not a real date.
 */
export function istDayStartOfKey(dayKey: string): Date | null {
  const match = DATE_KEY.exec(dayKey.trim());
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const start = new Date(Date.UTC(year, month - 1, day) - IST_OFFSET_MS);
  return istDateKey(start) === dayKey.trim() ? start : null;
}

/** The IST day of the month holding `at`, 1 to 31. */
export function istDayOfMonth(at: Date): number {
  return istCalendarDay(at).getUTCDate();
}

/**
 * `at` moved on by whole IST calendar months, keeping its IST time of day; a day
 * the target month lacks becomes its last. `anchorDay` is the day a run of
 * periods counts from, and comes back once a short month has cut it off.
 */
export function addIstMonths(
  at: Date,
  months: number,
  anchorDay?: number,
): Date {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth();
  const day = ist.getUTCDate();
  const lastDayOf = (m: number) =>
    new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
  const wanted =
    day === lastDayOf(month) && anchorDay && anchorDay > day ? anchorDay : day;
  ist.setUTCFullYear(
    year,
    month + months,
    Math.min(wanted, lastDayOf(month + months)),
  );
  return new Date(ist.getTime() - IST_OFFSET_MS);
}

/** The IST calendar month holding `at`, as `YYYY-MM`. */
export function istMonthKey(at: Date): string {
  return istDateKey(at).slice(0, 7);
}

/** The last `count` IST calendar months ending with the one holding `now`, oldest first. */
export function istMonthKeys(now: Date, count: number): string[] {
  const [year, month] = istMonthKey(now).split("-").map(Number);
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(year, month - count + i, 1)).toISOString().slice(0, 7),
  );
}

/** The instant that begins the IST calendar month named by `YYYY-MM`. */
export function istMonthStart(period: string): Date {
  const [year, month] = period.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, 1) - IST_OFFSET_MS);
}
