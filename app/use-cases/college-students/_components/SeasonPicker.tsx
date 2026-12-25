"use client";

import { useState } from "react";

import { TextLink } from "@/components/marketing/CtaLink";
import { PickerTabs } from "@/components/marketing/PickerTabs";
import { LEAD } from "@/components/marketing/Section";

import { SEASON } from "../data";

export function SeasonPicker() {
  const [selected, setSelected] = useState(3);
  const stage = SEASON[selected];
  return (
    <>
      <div className="grid gap-8 lg:grid-cols-[1fr_1.5fr] lg:gap-12">
        <PickerTabs
          label="Stage of the placement year"
          options={SEASON.map((option) => option.stage)}
          selected={selected}
          onSelect={setSelected}
          optionClassName="block w-full border-b-[1.5px] border-page-line py-[1.125rem] text-xl font-semibold"
          selectedClassName="rounded-xl border-transparent bg-page-deep px-5 text-white"
        />
        <div
          aria-live="polite"
          className="flex min-h-[20rem] flex-col items-start justify-center gap-5 rounded-3xl bg-page-soft p-[clamp(1.625rem,3.5vw,3.25rem)]"
        >
          <p className="text-balance font-headline text-[clamp(2rem,3.8vw,3.5rem)] font-extrabold leading-none tracking-[-0.045em]">
            {stage.title}
          </p>
          <p className={LEAD}>{stage.text}</p>
          <TextLink cta={stage.cta} />
        </div>
      </div>
      <p className="mt-5 text-sm text-zinc-600">
        Every college runs its own calendar. Check the dates with your placement
        cell.
      </p>
    </>
  );
}
