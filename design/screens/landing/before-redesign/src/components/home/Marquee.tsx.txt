"use client";

import { useState, type ReactNode } from "react";
import { Pause, Play } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/utils/tailwind";

// Set on the node: React 18 drops the `inert` prop and React 19 takes only a boolean.
const makeInert = (node: HTMLDivElement | null) =>
  node?.setAttribute("inert", "");

/** The items twice, for a loop with no gap; only the first set is read, focused or clicked. */
function MarqueeTrack({
  children,
  reverse,
  paused,
  decorative,
}: Readonly<{
  children: ReactNode;
  reverse: boolean;
  paused: boolean;
  decorative: boolean;
}>) {
  return (
    <div
      className={cn(
        "flex focus-within:[animation-play-state:paused] hover:[animation-play-state:paused]",
        reverse ? "animate-marquee-reverse" : "animate-marquee",
      )}
      // Inline: the `animation` shorthand in globals.css comes after the utilities and resets a class.
      style={paused ? { animationPlayState: "paused" } : undefined}
    >
      <div
        className="flex shrink-0"
        aria-hidden={decorative || undefined}
        ref={decorative ? makeInert : undefined}
      >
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
  /** The row repeats another row's items, so assistive technology skips it. */
  decorative?: boolean;
}

/** Rows that move by themselves, with one button that stops and starts them. */
export function Marquee({
  rows,
  label,
  fadeClassName,
  buttonClassName,
}: Readonly<{
  rows: readonly MarqueeRow[];
  /** What moves, for the button's name: "experts". */
  label: string;
  fadeClassName: string;
  buttonClassName?: string;
}>) {
  const [paused, setPaused] = useState(false);
  const fade = "pointer-events-none absolute bottom-0 top-0 z-10 w-32";
  return (
    <div className="space-y-8">
      {rows.map((row) => (
        <div key={row.key} className="relative">
          <div
            className={cn(
              fade,
              "left-0 bg-gradient-to-r to-transparent",
              fadeClassName,
            )}
          />
          <div
            className={cn(
              fade,
              "right-0 bg-gradient-to-l to-transparent",
              fadeClassName,
            )}
          />
          <MarqueeTrack
            reverse={row.reverse ?? false}
            paused={paused}
            decorative={row.decorative ?? false}
          >
            {row.items}
          </MarqueeTrack>
        </div>
      ))}
      <div className="flex justify-center motion-reduce:hidden">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={buttonClassName}
          onClick={() => setPaused((now) => !now)}
        >
          {paused ? (
            <Play aria-hidden className="mr-1.5 h-4 w-4" />
          ) : (
            <Pause aria-hidden className="mr-1.5 h-4 w-4" />
          )}
          {paused ? `Play ${label}` : `Pause ${label}`}
        </Button>
      </div>
    </div>
  );
}
