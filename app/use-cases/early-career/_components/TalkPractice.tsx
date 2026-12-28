"use client";

import { useState } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";

import { TALKS } from "../data";

export function TalkPractice() {
  const [selected, setSelected] = useState(0);
  const talk = TALKS[selected];
  return (
    <>
      <PickerTabs
        label="Conversation to practise"
        options={TALKS.map((option) => option.name)}
        selected={selected}
        onSelect={setSelected}
        className="mb-6 flex flex-wrap gap-2.5"
        optionClassName="rounded-full border-2 border-page-deep px-5 py-3 font-semibold"
        selectedClassName="bg-page-deep text-white"
      />
      <div aria-live="polite" className="grid gap-5 lg:grid-cols-[1fr_1.6fr]">
        <div className="rounded-[28px] border-2 border-page-line p-[clamp(1.5rem,3vw,2.5rem)]">
          <p className="font-semibold">What comes out</p>
          <p className="mt-4 text-xl md:text-2xl">“{talk.before}”</p>
        </div>
        <div className="rounded-[28px] bg-page-deep p-[clamp(1.5rem,3vw,2.5rem)] text-white lg:min-h-[17rem]">
          <p className="font-semibold">What you could say</p>
          <p className="mt-4 font-headline text-[clamp(1.625rem,2.8vw,2.625rem)] font-extrabold leading-[1.12] tracking-[-0.035em]">
            “{talk.after}”
          </p>
        </div>
      </div>
      <p aria-live="polite" className="mt-6 text-lg font-semibold">
        {talk.note}
      </p>
    </>
  );
}
