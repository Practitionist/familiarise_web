"use client";

import { useEffect, useRef } from "react";
import { Check } from "lucide-react";
import { cn } from "@/utils/tailwind";

/** A booking dialog's progress: each step is numbered, done ones are ticked, the current one carries `aria-current="step"`. */
export function BookingSteps({
  steps,
  current,
  className,
}: Readonly<{
  steps: readonly string[];
  current: number;
  className?: string;
}>) {
  const list = useRef<HTMLOListElement>(null);
  const previous = useRef(current);
  // A step change moves focus to the progress list so a screen reader hears where it is.
  useEffect(() => {
    if (previous.current !== current) list.current?.focus();
    previous.current = current;
  }, [current]);

  return (
    <ol
      ref={list}
      tabIndex={-1}
      aria-label="Booking progress"
      className={cn(
        "flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-border bg-muted/50 px-4 py-3 outline-none sm:px-6",
        className,
      )}
    >
      {steps.map((step, index) => (
        <li
          key={step}
          aria-current={index === current ? "step" : undefined}
          className={cn(
            "flex min-w-0 items-center gap-2 text-xs sm:text-sm",
            index > current
              ? "text-muted-foreground"
              : "font-medium text-foreground",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              "flex h-7 w-7 shrink-0 items-center justify-center rounded-full border",
              index <= current
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background",
            )}
          >
            {index < current ? <Check className="h-3.5 w-3.5" /> : index + 1}
          </span>
          <span>{step}</span>
        </li>
      ))}
    </ol>
  );
}
