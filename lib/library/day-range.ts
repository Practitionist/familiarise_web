import { dayRangeBounds } from "@/lib/time/grid-zone";

import type { LibraryQuery } from "./library-query";

/** A local-noon date names the calendar day; only its fields are read. */
const calendarDay = (key: string) => new Date(`${key}T12:00:00`);

/** The instants the Library's from and to days cover in the viewer's zone; null with neither set. */
export function sessionDayRange({
  from,
  to,
  zone,
}: Pick<LibraryQuery, "from" | "to" | "zone">): {
  gte?: Date;
  lt?: Date;
} | null {
  if (!from && !to) return null;
  const bounds = (key: string) =>
    dayRangeBounds(calendarDay(key), calendarDay(key), zone);
  return {
    ...(from ? { gte: bounds(from).start } : {}),
    ...(to ? { lt: bounds(to).end } : {}),
  };
}
