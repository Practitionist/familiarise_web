import { z } from "zod";

/**
 * A calendar day (`YYYY-MM-DD`, an ISO instant or a `Date`), kept as UTC midnight
 * of its UTC date: the value a calendar-day column holds as a plain timestamp or
 * a DATE. Zod's string formats refuse a day that does not exist, such as 30 February.
 */
export const CalendarDaySchema = z
  .union([
    z.date(),
    z
      .union([z.string().date(), z.string().datetime({ offset: true })])
      .transform((s) => new Date(s))
      // An offset such as +24:00 passes the format but makes an Invalid Date.
      .pipe(z.date()),
  ])
  .transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`));
