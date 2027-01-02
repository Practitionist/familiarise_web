"use client";

import { Check } from "lucide-react";

import { formatClockTime, formatDayLabel } from "@/lib/time/display";
import type { MissingClassDate } from "@/lib/scheduling/missing-dates";
import { cn } from "@/utils/tailwind";

const REASON: Record<MissingClassDate["reason"], string> = {
  taken: "is taken",
  closed: "is outside your open hours",
  cohost: "is closed for a co-host",
};

/** The dates a class's automatic search could not fill, each with the nearest free times to press instead. */
export function MissingDates({
  dates,
  placedStarts,
  zone,
  chosen,
  onChoose,
  busy,
}: Readonly<{
  dates: readonly MissingClassDate[];
  /** The sessions that do have a time: on a day that holds one, a missing date says its hour too. */
  placedStarts: readonly string[];
  zone: string;
  /** The time taken for each date, by the date's own start. */
  chosen: ReadonlyMap<string, string>;
  /** Null gives a date's time back. */
  onChoose: (date: string, start: string | null) => void;
  busy: boolean;
}>) {
  const dayOf = (start: string) => formatDayLabel(new Date(start), { zone });
  const nothingIsFree = dates.every((date) => date.free.length === 0);
  const isOnlySessionOf = (day: string) =>
    [...placedStarts, ...dates.map((date) => date.startsAt)].filter(
      (start) => dayOf(start) === day,
    ).length === 1;
  return (
    <ul
      aria-label="Dates without a time"
      className="max-h-[40vh] space-y-3 overflow-y-auto"
    >
      {dates.map((date) => {
        const onDay = dayOf(date.startsAt);
        const day = isOnlySessionOf(onDay)
          ? onDay
          : `${onDay} at ${formatClockTime(new Date(date.startsAt), { zone })}`;
        return (
          <li key={date.startsAt} className="space-y-1.5 text-sm">
            <p>
              <span className="font-medium">{day}</span> {REASON[date.reason]}.{" "}
              <span className="text-muted-foreground">
                {date.free.length > 0 && "Free instead:"}
                {date.free.length === 0 &&
                  (nothingIsFree
                    ? "No other time is free between this class's first and last day."
                    : "The free times left are offered for the other dates.")}
              </span>
            </p>
            {date.free.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {date.free.map((start) => {
                  const at = new Date(start);
                  const label = `${formatDayLabel(at, { zone })} at ${formatClockTime(at, { zone })}`;
                  const taken = chosen.get(date.startsAt) === start;
                  return (
                    <button
                      key={start}
                      type="button"
                      disabled={busy}
                      aria-pressed={taken}
                      aria-label={`${label}, in place of ${day}`}
                      onClick={() =>
                        onChoose(date.startsAt, taken ? null : start)
                      }
                      className={cn(
                        "inline-flex min-h-10 items-center gap-1.5 rounded-md border px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                        taken
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-input hover:bg-muted",
                      )}
                    >
                      {taken && <Check aria-hidden className="h-4 w-4" />}
                      {label}
                    </button>
                  );
                })}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
