"use client";

import { useState } from "react";

import { cn } from "@/utils/tailwind";

const SEATS = Array.from({ length: 20 }, (_, i) => i + 1);

export function SeatGrid() {
  const [taken, setTaken] = useState<ReadonlySet<number>>(
    () => new Set(SEATS.slice(0, 8)),
  );

  const toggle = (seat: number) =>
    setTaken((current) => {
      const next = new Set(current);
      if (!next.delete(seat)) next.add(seat);
      return next;
    });

  return (
    <div className="grid w-full min-w-0 items-center gap-8 rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)] text-zinc-950 md:grid-cols-[1.3fr_1fr] xl:grid-cols-[2fr_1fr]">
      <fieldset
        aria-label="Seats"
        className="grid grid-cols-5 gap-2 xl:grid-cols-10"
      >
        {SEATS.map((seat) => (
          <button
            key={seat}
            type="button"
            aria-pressed={taken.has(seat)}
            aria-label={`Seat ${seat}`}
            onClick={() => toggle(seat)}
            className={cn(
              "aspect-square min-w-0 rounded-[12px] border-2 border-page-deep font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep",
              taken.has(seat) ? "bg-page-deep text-white" : "text-page-deep",
            )}
          >
            {seat}
          </button>
        ))}
      </fieldset>
      <div aria-live="polite">
        <p className="font-headline text-4xl font-extrabold tracking-[-0.04em] md:text-5xl">
          {taken.size} of {SEATS.length} seats used
        </p>
        <p className="mt-4 text-xl">
          {taken.size === 1
            ? "1 person can book this term"
            : `${taken.size} people can book this term`}
        </p>
        <p className="mt-6 text-zinc-600">
          Tap a seat to give it to someone, or to free it.
        </p>
      </div>
    </div>
  );
}
