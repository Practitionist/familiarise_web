import { formatClockTime } from "@/lib/time/display";
import {
  partitionWeeklyRows,
  weeklyRowIntervalsInRange,
  type Interval,
  type NullableWeeklyRowLocalColumns,
} from "@/utils/schedule/weekly-projection";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

export interface WeekdayHours {
  day: string;
  /** "10:00 am – 1:00 pm", earliest first. */
  hours: string[];
}

/**
 * An expert's weekly hours as days of the viewer's week, Monday first; a day
 * with none is left out. Rows go through the booking calendar's own projection,
 * so an expert's evening can be the viewer's next morning.
 */
export function weeklyHours(
  rows: readonly NullableWeeklyRowLocalColumns[],
  zone: string,
  now: Date,
): WeekdayHours[] {
  const until = new Date(now.getTime() + WEEK_MS);
  const next = partitionWeeklyRows(rows)
    .usable.flatMap((row) =>
      weeklyRowIntervalsInRange(row, now, until).slice(0, 1),
    )
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  // Windows that touch read as one stretch.
  const stretches: Interval[] = [];
  for (const { start, end } of next) {
    const last = stretches.at(-1);
    if (last && start <= last.end) {
      if (end > last.end) last.end = end;
    } else stretches.push({ start, end });
  }
  const weekday = new Intl.DateTimeFormat("en-IN", {
    weekday: "long",
    timeZone: zone,
  });
  const minuteOfDay = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: zone,
  });
  return WEEKDAYS.map((day) => ({
    day,
    hours: stretches
      .filter(({ start }) => weekday.format(start) === day)
      .sort((a, b) =>
        minuteOfDay.format(a.start).localeCompare(minuteOfDay.format(b.start)),
      )
      .map(
        ({ start, end }) =>
          `${formatClockTime(start, { zone })} – ${formatClockTime(end, { zone })}`,
      ),
  })).filter(({ hours }) => hours.length > 0);
}
