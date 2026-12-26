"use client";

import type { LucideIcon } from "lucide-react";

import { cn } from "@/utils/tailwind";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: LucideIcon;
}

export interface SegmentedProps<T extends string> {
  /** Names the group, e.g. "View" or "Organise by". */
  label: string;
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
  className?: string;
}

/** Two to four ways of showing the same list; the pressed one is in use. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  className,
}: Readonly<SegmentedProps<T>>) {
  return (
    <fieldset
      aria-label={label}
      className={cn(
        "inline-flex w-fit min-w-0 max-w-full overflow-x-auto rounded-lg border border-border bg-card p-0.5",
        className,
      )}
    >
      {options.map(({ value: option, label: text, icon: Icon }) => (
        <button
          key={option}
          type="button"
          aria-pressed={option === value}
          onClick={() => onChange(option)}
          className={cn(
            "inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            option === value
              ? "bg-foreground text-background"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {Icon && <Icon className="h-4 w-4" aria-hidden />}
          {text}
        </button>
      ))}
    </fieldset>
  );
}
