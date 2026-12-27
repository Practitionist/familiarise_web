"use client";

import { useState } from "react";

import { TextLink } from "@/components/marketing/CtaLink";
import { HEADING, LEAD, WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { RESUME_CTA, RESUME_LINES } from "../data";

export function ResumeQuestions() {
  const [selected, setSelected] = useState(0);
  return (
    <section className="bg-page-deep py-[clamp(4.25rem,8.5vw,8rem)] text-white">
      <div
        className={cn(
          WRAP,
          "grid items-center gap-10 lg:grid-cols-[1fr_1.1fr] lg:gap-[6vw]",
        )}
      >
        <div>
          <h2 className={HEADING}>Know what they’ll ask about your resume.</h2>
          <p className={cn(LEAD, "mt-5")}>
            Nothing here is a trap. It’s just easier when you’ve heard the
            question before. Tap a line to see one that might come up.
          </p>
          <p
            aria-live="polite"
            className="my-7 flex min-h-[7.5rem] items-center rounded-[26px] rounded-bl-[5px] bg-page-soft px-6 py-5 font-headline text-[clamp(1.5rem,2.4vw,2.125rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-page-deep"
          >
            “{RESUME_LINES[selected].question}”
          </p>
          <TextLink cta={RESUME_CTA} />
        </div>
        <div className="rounded bg-white p-[clamp(1.375rem,3vw,2.75rem)] text-zinc-900 shadow-[0_24px_60px_rgba(0,0,0,0.2)] lg:-rotate-1">
          <div className="flex items-baseline justify-between gap-3 border-b-2 border-zinc-900 pb-3">
            <p className="text-2xl font-bold">Your name</p>
            <p className="text-sm">B.Tech, final year</p>
          </div>
          <p className="mb-1.5 mt-5 font-bold">Projects and activities</p>
          {RESUME_LINES.map((line, i) => (
            <button
              key={line.question}
              type="button"
              aria-pressed={i === selected}
              onClick={() => setSelected(i)}
              className="block w-full rounded-md px-2.5 py-3 text-left hover:bg-zinc-100 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep"
            >
              {line.lead}
              <mark
                className={cn(
                  "text-inherit",
                  i === selected
                    ? "rounded bg-page-line px-1.5 py-0.5 font-semibold"
                    : "border-b-2 border-dashed border-current bg-transparent",
                )}
              >
                {line.picked}
              </mark>
              {line.rest}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
