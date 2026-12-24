"use client";

import { useState } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";

import { ROUTES } from "../data";

export function RouteMap() {
  const [selected, setSelected] = useState(0);
  const route = ROUTES[selected];
  return (
    <div className="grid w-full max-w-[1120px] gap-6 lg:grid-cols-[1fr_1.55fr]">
      <PickerTabs
        label="Kind of move"
        options={ROUTES.map((option) => option.name)}
        selected={selected}
        onSelect={setSelected}
        className="flex flex-wrap content-start gap-2 lg:flex-col"
        optionClassName="rounded-[14px] border-2 border-white/40 px-5 py-3 font-semibold text-white lg:py-4 lg:text-lg"
        selectedClassName="border-white bg-white text-page-deep"
      />
      <div
        aria-live="polite"
        className="grid content-start gap-5 rounded-[24px] bg-white p-[clamp(1.375rem,3.5vw,3rem)] text-zinc-950 lg:min-h-[27rem]"
      >
        <div>
          <h2 className="text-xl font-bold">What comes with you</h2>
          <p className="mt-1.5 text-lg">{route.keep}</p>
        </div>
        <div className="border-t-[1.5px] border-page-line pt-5">
          <h2 className="text-xl font-bold">What’s new</h2>
          <p className="mt-1.5 text-lg">{route.learn}</p>
        </div>
        <div className="mt-auto rounded-[24px] rounded-bl-[5px] bg-page-soft p-6">
          <h2 className="font-semibold">Ask someone who did it</h2>
          <p className="mt-2 font-headline text-[clamp(1.5rem,2.4vw,2.25rem)] font-extrabold leading-[1.12] tracking-[-0.035em]">
            “{route.ask}”
          </p>
        </div>
      </div>
    </div>
  );
}
