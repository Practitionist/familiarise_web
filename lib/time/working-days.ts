import { fromZonedTime, toZonedTime } from "date-fns-tz";
import { addDays, isWeekend, startOfDay } from "date-fns";

import { LAUNCH_TIMEZONE } from "@/lib/scheduling/weeklyUtcOffset";

/** The instant `days` working days (Monday to Friday in India, bank holidays not counted) before `now`. */
export function workingDaysBefore(now: Date, days: number): Date {
  let at = toZonedTime(now, LAUNCH_TIMEZONE);
  // A weekend has earned nothing since Friday ended.
  let day = at;
  if (isWeekend(at)) {
    while (isWeekend(day)) day = addDays(day, -1);
    at = startOfDay(addDays(day, 1));
  }
  const ofDayMs = at.getTime() - startOfDay(day).getTime();
  for (let left = days; left > 0;) {
    day = addDays(day, -1);
    if (!isWeekend(day)) left -= 1;
  }
  return fromZonedTime(
    new Date(startOfDay(day).getTime() + ofDayMs),
    LAUNCH_TIMEZONE,
  );
}
