"use client";

import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

/** One fact about what is being scheduled: "Week · 3 of 12". */
export interface ContextChip {
  key: string;
  label: string;
  value: string;
  /** The full sentence, for the hover title. */
  title?: string;
  /** The booking's own dates: the one chip drawn heavier than the rest. */
  emphasis?: boolean;
}

/**
 * One row of chips above the scheduling grid (plan cadence, the booking's
 * dates, plan end, earliest start, display zone) in place of stacked banners,
 * so the grid keeps the height. The booking's dates are the emphasised chip.
 */
export function SchedulingContextBar({
  chips,
  trailing,
  className,
}: Readonly<{
  chips: readonly ContextChip[];
  /** The zone line and its switch, at the end of the row. */
  trailing?: ReactNode;
  className?: string;
}>) {
  if (chips.length === 0 && !trailing) return null;
  return (
    <div
      data-testid="scheduling-context"
      className={cn("flex flex-wrap items-center gap-2", className)}
    >
      {chips.map((chip) => (
        <span
          key={chip.key}
          title={chip.title}
          data-chip={chip.key}
          data-emphasis={chip.emphasis ? "" : undefined}
          className={cn(
            "rounded-full border bg-background px-2.5 py-0.5 text-xs",
            chip.emphasis
              ? "border-2 border-foreground font-semibold text-foreground"
              : "border-border text-muted-foreground",
          )}
        >
          {chip.label}{" "}
          <span className="font-medium text-foreground">{chip.value}</span>
        </span>
      ))}
      {trailing}
    </div>
  );
}
