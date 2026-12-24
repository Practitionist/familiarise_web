"use client";

import { useState } from "react";

import { TextLink } from "@/components/marketing/CtaLink";
import { PickerTabs } from "@/components/marketing/PickerTabs";

import type { Round } from "../data";

const BUBBLE = "w-fit max-w-[88%] px-5 py-4 text-lg md:text-xl";

export function RoundPicker({ rounds }: Readonly<{ rounds: Round[] }>) {
  const [selected, setSelected] = useState(1);
  const round = rounds[selected];
  return (
    <div className="grid items-start gap-8 lg:grid-cols-[1fr_1.25fr] lg:gap-[6vw]">
      <PickerTabs
        label="Interview round"
        options={rounds.map((option) => option.name)}
        selected={selected}
        onSelect={setSelected}
        className="flex flex-wrap gap-x-5 lg:flex-col lg:items-start"
        optionClassName="py-1 font-headline text-[clamp(1.75rem,3.5vw,3.25rem)] font-extrabold leading-tight tracking-[-0.04em] text-zinc-500 hover:text-page-deep"
        selectedClassName="text-page-deep"
      />
      <div
        aria-live="polite"
        className="grid min-h-[24rem] content-center gap-3.5 rounded-[28px] bg-page-soft p-[clamp(1.5rem,3.5vw,3rem)]"
      >
        <p className={`${BUBBLE} rounded-[20px] rounded-bl-[5px] bg-white`}>
          <span className="sr-only">Interviewer: </span>
          {round.question}
        </p>
        <p
          className={`${BUBBLE} justify-self-end rounded-[20px] rounded-br-[5px] bg-page-deep text-white`}
        >
          <span className="sr-only">You: </span>
          {round.answer}
        </p>
        <p className={`${BUBBLE} rounded-[20px] rounded-bl-[5px] bg-white`}>
          <span className="sr-only">Interviewer: </span>
          {round.followUp}
        </p>
        <p className="mt-3 font-semibold">{round.note}</p>
        <div>
          <TextLink cta={round.cta} />
        </div>
      </div>
    </div>
  );
}
