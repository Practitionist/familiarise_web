"use client";

import { useState } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";
import { HEADING, LEAD, WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { REFUND_STATES } from "../data";

export function RefundRule() {
  const [selected, setSelected] = useState(0);
  const state = REFUND_STATES[selected];
  return (
    <section className="bg-page-deep py-[clamp(4.25rem,8.5vw,8rem)] text-white">
      <div
        className={cn(
          WRAP,
          "grid items-center gap-10 lg:grid-cols-[1fr_1.15fr] lg:gap-[6vw]",
        )}
      >
        <div className="min-w-0">
          <h2 className={HEADING}>One simple refund rule</h2>
          <p className={cn(LEAD, "mt-5")}>
            Until you download or play it, you can give it back.
          </p>
          <PickerTabs
            label="Where you are with the product"
            options={REFUND_STATES.map((option) => option.tab)}
            selected={selected}
            onSelect={setSelected}
            className="mt-7 flex flex-wrap gap-2"
            optionClassName="rounded-full border-2 border-white px-5 py-3 font-semibold focus-visible:outline-white"
            selectedClassName="border-page-soft bg-page-soft text-page-deep"
          />
        </div>
        <div
          aria-live="polite"
          className="min-h-[15rem] min-w-0 rounded-[28px] bg-white p-[clamp(1.5rem,4vw,3.75rem)] text-page-deep"
        >
          <p>{state.when}</p>
          <p className="mb-3 mt-6 text-balance font-headline text-[clamp(2.375rem,4.6vw,4.375rem)] font-extrabold leading-none tracking-[-0.045em]">
            {state.result}
          </p>
          <p>{state.text}</p>
        </div>
      </div>
    </section>
  );
}
