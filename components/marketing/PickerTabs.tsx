"use client";

import { cn } from "@/utils/tailwind";

/** A list of choices where one is always selected and drives the panel beside it. */
export function PickerTabs({
  label,
  options,
  selected,
  onSelect,
  className,
  optionClassName,
  selectedClassName,
}: Readonly<{
  label: string;
  options: string[];
  selected: number;
  onSelect: (index: number) => void;
  className?: string;
  optionClassName: string;
  selectedClassName: string;
}>) {
  return (
    <fieldset aria-label={label} className={cn("min-w-0", className)}>
      {options.map((option, i) => (
        <button
          key={option}
          type="button"
          aria-pressed={i === selected}
          onClick={() => onSelect(i)}
          className={cn(
            "text-left focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-current",
            optionClassName,
            i === selected && selectedClassName,
          )}
        >
          {option}
        </button>
      ))}
    </fieldset>
  );
}
