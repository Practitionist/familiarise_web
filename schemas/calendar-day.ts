import { z } from "zod";

/**
 * A calendar day (`YYYY-MM-DD` or an ISO instant), kept as UTC midnight of its
 * UTC date: the value a calendar-day column holds as a plain timestamp or a DATE.
 */
export const CalendarDaySchema = z.coerce
  .date()
  .transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`));
