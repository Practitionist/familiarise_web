"use client";

import { useEffect, useRef } from "react";

import type { PlanWeek } from "@/lib/booking/plan-weeks";
import { formatDateRangeLabel } from "@/lib/time/display";
import { cn } from "@/utils/tailwind";

/** Said before the week's own note; a week that asks nothing says only its note. */
const STATE_WORD: Partial<Record<PlanWeek["state"], string>> = {
  filled: "Filled",
  open: "Open now",
  attention: "Needs attention",
};

const STATE_CLASS: Record<PlanWeek["state"], string> = {
  filled: "border-border bg-muted text-foreground",
  open: "border-primary bg-card text-foreground",
  attention:
    "border-amber-600 bg-card text-amber-700 dark:border-amber-400 dark:text-amber-400",
  later: "border-dashed border-border bg-card text-muted-foreground",
  closed: "border-border bg-card text-muted-foreground",
};

/**
 * Where a multi-week plan stands, one card per plan week, in the plan's zone.
 * It shows and never picks: the grid below places the open week only.
 */
export function PlanWeekRail({
  weeks,
  zone,
}: Readonly<{ weeks: readonly PlanWeek[]; zone: string }>) {
  const listRef = useRef<HTMLOListElement>(null);
  const current = weeks.find((week) => week.state === "open")?.number;

  // A long plan opens on its open week; only the row scrolls, never the page.
  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>("[aria-current]");
    if (list && item) list.scrollLeft = item.offsetLeft - list.offsetLeft;
  }, [current]);

  if (weeks.length < 2) return null;
  return (
    <ol
      ref={listRef}
      aria-label="Plan weeks"
      // Scrolls sideways, so the keyboard must be able to reach it.
      tabIndex={0}
      className="flex shrink-0 gap-2 overflow-x-auto pb-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {weeks.map((week) => {
        const word = STATE_WORD[week.state];
        return (
          <li
            key={week.number}
            aria-current={week.number === current ? "step" : undefined}
            className={cn(
              "shrink-0 whitespace-nowrap rounded-md border px-2.5 py-1.5",
              STATE_CLASS[week.state],
            )}
          >
            <p>
              <span className="font-medium">Week {week.number}</span>
              <span className="ml-2 text-muted-foreground">
                {formatDateRangeLabel(week.startsAt, week.lastInstant, {
                  zone,
                })}
              </span>
            </p>
            <p>{word ? `${word}: ${week.note}` : week.note}</p>
          </li>
        );
      })}
    </ol>
  );
}
