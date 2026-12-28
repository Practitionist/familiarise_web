"use client";

import { useState, type ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { H2 } from "./ui";

// Set on the node: React 18 drops the `inert` prop and React 19 takes only a boolean.
const makeInert = (node: HTMLDivElement | null) =>
  node?.setAttribute("inert", "");

/** The items twice, for a loop with no gap; only the first set is read, focused or clicked. */
function MarqueeTrack({
  children,
  reverse,
  paused,
  seconds,
  focusLabel,
}: Readonly<{
  children: ReactNode;
  reverse: boolean;
  paused: boolean;
  seconds: number;
  focusLabel?: string;
}>) {
  return (
    <div
      {...(focusLabel && {
        role: "group",
        "aria-label": focusLabel,
        tabIndex: 0,
      })}
      className={cn(
        "flex w-max py-2.5 focus-within:[animation-play-state:paused] hover:[animation-play-state:paused] motion-reduce:w-auto",
        reverse ? "animate-marquee-reverse" : "animate-marquee",
      )}
      // Inline: the `animation` shorthand in globals.css comes after the utilities and resets a class.
      style={{
        animationDuration: `${seconds}s`,
        animationPlayState: paused ? "paused" : undefined,
      }}
    >
      <div className="flex shrink-0" data-copy="read">
        {children}
      </div>
      <div
        className="flex shrink-0 motion-reduce:hidden"
        aria-hidden
        ref={makeInert}
      >
        {children}
      </div>
    </div>
  );
}

export interface MarqueeRow {
  key: string;
  items: ReactNode;
  reverse?: boolean;
  /** How long one loop takes. */
  seconds: number;
}

/** A heading over rows that move by themselves, with one button that stops and starts them. */
export function Marquee({
  id,
  title,
  aside,
  rows,
  label,
  focusRows = false,
}: Readonly<{
  id: string;
  title: ReactNode;
  /** What sits beside the heading, before the pause button. */
  aside: ReactNode;
  rows: readonly MarqueeRow[];
  /** What moves, for the button's name: "experts". */
  label: string;
  /** For cards with nothing to focus: the row takes focus, so a keyboard can scroll it when movement is off. */
  focusRows?: boolean;
}>) {
  const [paused, setPaused] = useState(false);
  const action = paused ? "Play movement" : "Pause movement";
  return (
    <>
      <div
        className={cn(
          WRAP,
          "mb-[clamp(1.75rem,4vw,3.5rem)] flex flex-wrap items-end justify-between gap-x-[60px] gap-y-4",
        )}
      >
        <h2 id={id} className={cn(H2, "max-w-[13em]")}>
          {title}
        </h2>
        <div className="flex max-w-[30em] flex-wrap items-center gap-x-[18px] text-zinc-400">
          {aside}
          <button
            type="button"
            aria-label={`${action} of the ${label}`}
            onClick={() => setPaused((now) => !now)}
            className="min-h-11 text-sm font-semibold text-white underline underline-offset-4 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-white motion-reduce:hidden"
          >
            {action}
          </button>
        </div>
      </div>
      <div className="space-y-2.5">
        {rows.map((row) => (
          <div
            key={row.key}
            className="overflow-hidden [mask-image:linear-gradient(90deg,transparent,#000_6%,#000_94%,transparent)] motion-reduce:[mask-image:none]"
          >
            <MarqueeTrack
              reverse={row.reverse ?? false}
              paused={paused}
              seconds={row.seconds}
              focusLabel={focusRows ? `Row of ${label}` : undefined}
            >
              {row.items}
            </MarqueeTrack>
          </div>
        ))}
      </div>
    </>
  );
}
