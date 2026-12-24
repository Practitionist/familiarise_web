"use client";

import { useState } from "react";

import { cn } from "@/utils/tailwind";

import { WEEKS } from "../data";

export function PlanPicker() {
  const [selected, setSelected] = useState(0);
  const week = WEEKS[selected];
  return (
    <div className="w-full max-w-[980px] rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)] shadow-[0_24px_70px_rgba(0,0,0,0.15)]">
      <p>
        <strong>An example three-month plan</strong> · one session a week
      </p>
      <div
        role="group"
        aria-label="Week of the plan"
        className="my-6 grid grid-cols-6 gap-2 md:grid-cols-12"
      >
        {WEEKS.map((option, i) => (
          <button
            key={option.title}
            type="button"
            aria-label={`Week ${i + 1}`}
            aria-pressed={i === selected}
            onClick={() => setSelected(i)}
            className={cn(
              "flex h-[clamp(5.625rem,11vw,9.375rem)] flex-col items-center justify-between rounded-xl py-2.5 font-semibold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep",
              i === selected ? "bg-page-deep text-white" : "bg-zinc-100",
            )}
          >
            <span>{i + 1}</span>
            <span aria-hidden className="size-4 rounded-full bg-page-line" />
          </button>
        ))}
      </div>
      <div aria-live="polite" className="min-h-[10rem] sm:min-h-[7rem]">
        <p>Week {selected + 1}</p>
        <p className="mb-2 mt-1 text-balance font-headline text-[clamp(1.625rem,3vw,2.625rem)] font-extrabold leading-none tracking-[-0.045em]">
          {week.title}
        </p>
        <p>{week.text}</p>
      </div>
    </div>
  );
}
