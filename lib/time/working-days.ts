import { getTimezoneOffset } from "date-fns-tz";

import { LAUNCH_TIMEZONE } from "@/lib/scheduling/weeklyUtcOffset";

const DAY_MS = 86_400_000;
const isWeekend = (at: Date) => at.getUTCDay() === 0 || at.getUTCDay() === 6;

/** The instant `days` working days (Monday to Friday in India, bank holidays not counted) before `now`. */
export function workingDaysBefore(now: Date, days: number): Date {
  // India's wall clock held as UTC, so the host's own zone and its clock changes never count.
  const offsetMs = getTimezoneOffset(LAUNCH_TIMEZONE, now);
  let at = new Date(now.getTime() + offsetMs);
  const back = () => {
    at = new Date(at.getTime() - DAY_MS);
  };
  // A weekend has earned nothing since Friday ended.
  if (isWeekend(at)) {
    at.setUTCHours(24, 0, 0, 0);
    while (isWeekend(new Date(at.getTime() - 1))) back();
  }
  for (let left = days; left > 0;) {
    back();
    if (!isWeekend(at)) left -= 1;
  }
  return new Date(at.getTime() - offsetMs);
}
