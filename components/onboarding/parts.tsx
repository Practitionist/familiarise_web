"use client";

/** The pieces every onboarding and gate step is built from. */

import { Check } from "lucide-react";
import { useId, type ReactNode } from "react";
import { OUTLINE, PRIMARY } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

export const FIELD =
  "h-12 rounded-xl border-zinc-300 bg-white text-base shadow-none md:text-base";
export const AREA =
  "rounded-xl border-zinc-300 bg-white text-base shadow-none md:text-base";
export const LABEL = "text-base font-bold";
export const MUTED = "text-zinc-600";
export const INLINE_LINK =
  "font-semibold text-zinc-950 underline underline-offset-4";
/** A text button with a 44px target. */
export const ACTION_LINK = cn(INLINE_LINK, "inline-flex min-h-11 items-center");
export const PANEL_TITLE =
  "font-headline text-[1.375rem] font-extrabold leading-tight tracking-[-0.025em]";
export const PAGE_TITLE =
  "text-balance font-headline text-[clamp(1.875rem,3vw,3.25rem)] font-extrabold leading-[1.05] tracking-[-0.04em]";
export const PRIMARY_BUTTON = PRIMARY;
export const SECONDARY_BUTTON = cn(OUTLINE, "border-zinc-300");

export function Panel({
  title,
  sub,
  aside,
  children,
  className,
}: Readonly<{
  title?: ReactNode;
  sub?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}>) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={title ? headingId : undefined}
      className={cn(
        "min-w-0 rounded-2xl border border-zinc-200 bg-white p-5 md:p-6",
        className,
      )}
    >
      {title && (
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h2 id={headingId} className={PANEL_TITLE}>
              {title}
            </h2>
            {sub && <p className={cn("mt-1", MUTED)}>{sub}</p>}
          </div>
          {aside}
        </div>
      )}
      {children}
    </section>
  );
}

/**
 * Back on the left, the step's own button on the right. On a phone the row stays
 * at the bottom of the screen.
 */
export function StepActions({
  onBack,
  backDisabled,
  children,
}: Readonly<{
  onBack?: () => void;
  backDisabled?: boolean;
  children: ReactNode;
}>) {
  return (
    <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap gap-3 border-t border-zinc-200 bg-white px-4 py-3 md:-mx-8 md:px-8 lg:static lg:mx-0 lg:justify-between lg:border-0 lg:px-0">
      {onBack ? (
        <button
          type="button"
          onClick={onBack}
          disabled={backDisabled}
          className={cn(SECONDARY_BUTTON, "px-5")}
        >
          Back
        </button>
      ) : (
        <span className="hidden lg:block" />
      )}
      {/* `contents` on a phone, so a full-width button can take its own row. */}
      <div className="contents sm:flex sm:flex-1 sm:justify-end sm:gap-3 lg:flex-none">
        {children}
      </div>
    </div>
  );
}

/** The one button that moves a step forward; fills the phone's bar. */
export const STEP_BUTTON = cn(PRIMARY, "flex-1 lg:flex-none lg:px-10");

/** Choices people press on and off. */
export function Chips<T extends { id: string; name: string }>({
  labelledBy,
  items,
  selected,
  onChange,
}: Readonly<{
  labelledBy: string;
  items: readonly T[];
  selected: readonly T[];
  onChange: (next: T[]) => void;
}>) {
  return (
    <div
      role="group"
      aria-labelledby={labelledBy}
      className="flex flex-wrap gap-2"
    >
      {items.map((item) => {
        const on = selected.some((s) => s.id === item.id);
        return (
          <button
            key={item.id}
            type="button"
            aria-pressed={on}
            onClick={() =>
              onChange(
                on
                  ? selected.filter((s) => s.id !== item.id)
                  : [...selected, item],
              )
            }
            className={cn(
              "inline-flex min-h-11 items-center gap-1.5 rounded-full border px-4 text-left font-semibold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-zinc-950",
              on
                ? "border-zinc-950 bg-zinc-950 text-white"
                : "border-zinc-300 bg-white",
            )}
          >
            {on && (
              <Check
                aria-hidden="true"
                className="h-4 w-4 shrink-0"
                strokeWidth={3}
              />
            )}
            {item.name}
          </button>
        );
      })}
    </div>
  );
}
