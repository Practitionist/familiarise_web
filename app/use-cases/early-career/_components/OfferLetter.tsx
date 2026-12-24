"use client";

import { useState } from "react";

import { SUBHEADING } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { CTC, OFFER } from "../data";

export function OfferLetter() {
  const [selected, setSelected] = useState(2);
  const line = OFFER[selected];
  return (
    <div className="grid w-full max-w-[1080px] gap-5 text-zinc-950 lg:grid-cols-[1.15fr_1fr]">
      <div className="rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)]">
        <p className="text-sm">Your offer, a year</p>
        <p className="whitespace-nowrap border-b-2 border-zinc-950 pb-4 font-headline text-[clamp(2.5rem,5vw,4.25rem)] font-extrabold leading-none tracking-[-0.045em]">
          {CTC}
        </p>
        {OFFER.map((option, i) => (
          <button
            key={option.line}
            type="button"
            aria-pressed={i === selected}
            onClick={() => setSelected(i)}
            className={cn(
              "flex w-full items-baseline justify-between gap-4 border-b border-zinc-200 px-3 py-3.5 text-left hover:bg-zinc-100 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep",
              i === selected &&
                "rounded-lg border-transparent bg-page-soft font-semibold hover:bg-page-soft",
            )}
          >
            <span>{option.line}</span>
            <span className="whitespace-nowrap">{option.amount}</span>
          </button>
        ))}
      </div>
      <div
        aria-live="polite"
        className="flex min-h-[22rem] flex-col rounded-[20px] bg-page-soft p-[clamp(1.5rem,3vw,2.5rem)]"
      >
        <p className={SUBHEADING}>{line.title}</p>
        <p className="mt-4 text-lg">{line.text}</p>
        <p className="mt-auto pt-6 font-semibold">You could ask</p>
        <p className="mt-2 rounded-[20px] rounded-bl-[5px] bg-white px-5 py-4 text-lg">
          “{line.ask}”
        </p>
      </div>
    </div>
  );
}
