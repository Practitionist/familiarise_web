"use client";

import { cn } from "@/utils/tailwind";

export interface FilterChipsProps<T extends string> {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  className?: string;
}

/** Every choice of one filter in view, one tap away; the padding keeps focus rings whole. */
export function FilterChips<T extends string>({
  label,
  value,
  options,
  onChange,
  className,
}: Readonly<FilterChipsProps<T>>) {
  return (
    <fieldset
      aria-label={label}
      className={cn(
        "-mx-1 flex min-w-0 items-center gap-2 overflow-x-auto border-0 px-1 py-0.5 scrollbar-hide",
        className,
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={cn(
            "inline-flex min-h-10 sm:min-h-9 shrink-0 items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            option.value === value
              ? "border-foreground bg-foreground text-background"
              : "border-border bg-card text-muted-foreground hover:border-foreground/30 hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}
