import Link from "next/link";
import type { ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { CallDemo, QuestionsDemo } from "./BandDemos";
import { BANDS, type WayId } from "./data";
import { Arrow, FOCUS_LIGHT, Illustration, SectionHead, TEXT_LINK } from "./ui";

const WEEKS = [
  "Goals",
  "Code",
  "Code",
  "Design",
  "Design",
  "Mock",
  "Review",
  "Build",
  "Build",
  "Mock",
  "Apply",
  "Next",
];
const CURRENT_WEEK = 4;

const SESSIONS = [
  { when: "Week 1", title: "One server, honestly" },
  { when: "Week 2", title: "Where the data lives" },
  { when: "Week 3", title: "Caches, and when they lie" },
];

const FILES = [
  { kind: "PDF", name: "The guide, 32 pages", size: "2.4 MB" },
  { kind: "DOC", name: "Blank resume to fill in", size: "84 KB" },
  { kind: "MP4", name: "A resume, rewritten live", size: "18 min" },
  { kind: "PDF", name: "Follow-up questions list", size: "310 KB" },
];

const CAPTION = "mb-3.5 font-semibold";
const NOTE = "mt-3.5 text-[0.9375rem] text-[#e6e3ec]";

const DEMOS: Record<WayId, ReactNode> = {
  call: <CallDemo />,
  mentorship: (
    <>
      <p className={CAPTION}>Twelve weeks together, week 5</p>
      <ol className="grid grid-cols-4 gap-2">
        {WEEKS.map((topic, i) => (
          <li
            key={`${i + 1} ${topic}`}
            className={cn(
              "flex min-h-[82px] flex-col justify-between rounded-xl border-[1.5px] border-white/35 p-2.5 text-sm font-bold",
              i < CURRENT_WEEK &&
                "border-[#fde4e8] bg-[#fde4e8] text-[#4a0b21]",
              i === CURRENT_WEEK &&
                "-translate-y-2 border-white bg-white text-[#4a0b21] shadow-xl",
            )}
          >
            <small className="font-headline text-[1.375rem] font-extrabold leading-none">
              {i + 1}
            </small>
            {topic}
          </li>
        ))}
      </ol>
      <p className={NOTE}>Next call: Thursday, 8:00 pm</p>
    </>
  ),
  classes: (
    <>
      <p className={CAPTION}>System design from the ground up</p>
      <ol className="border-b-[1.5px] border-white/25">
        {SESSIONS.map((session) => (
          <li
            key={session.when}
            className="grid grid-cols-[5.5rem_1fr_auto] items-center gap-3 border-t-[1.5px] border-white/25 py-[18px]"
          >
            <span className="whitespace-nowrap font-headline text-2xl font-extrabold text-[#fff0b8]">
              {session.when}
            </span>
            <span>{session.title}</span>
            <span className="whitespace-nowrap text-sm">10:00 am</span>
          </li>
        ))}
      </ol>
      <p className={NOTE}>9 more sessions · 3 of 15 seats left</p>
    </>
  ),
  webinars: (
    <>
      <p className={CAPTION}>Guesstimates, out loud · questions</p>
      <QuestionsDemo />
    </>
  ),
  products: (
    <>
      <p className={CAPTION}>The resume that survives follow-up questions</p>
      <ul className="space-y-2">
        {FILES.map((file) => (
          <li
            key={file.name}
            className="grid grid-cols-[48px_1fr_auto] items-center gap-3.5 rounded-xl bg-[#2b2823] px-3.5 py-3 even:ml-5"
          >
            <span className="grid h-12 place-items-center rounded-md bg-[#ffe27a] font-headline text-[0.8125rem] font-extrabold text-[#1c1a17]">
              {file.kind}
            </span>
            <span>{file.name}</span>
            <small className="whitespace-nowrap text-sm text-[#cfc9bd]">
              {file.size}
            </small>
          </li>
        ))}
      </ul>
      <p className={NOTE}>If a file is replaced, buyers get the new one</p>
    </>
  ),
};

export function BandsSection() {
  return (
    <section aria-labelledby="five-ways">
      <SectionHead id="five-ways" title="Five ways to learn from someone">
        <p>From one question this week to a few months with the same person.</p>
      </SectionHead>
      {BANDS.map((band) => (
        <div
          key={band.id}
          id={`way-${band.id}`}
          className={cn(
            "scroll-mt-20 overflow-hidden py-[clamp(2.5rem,5vw,4.5rem)] text-white md:py-[clamp(3.5rem,5vw,6.875rem)]",
            band.ground,
          )}
        >
          <div
            className={cn(
              WRAP,
              "grid items-center gap-x-[6vw] gap-y-8 md:grid-cols-[1.15fr_1fr] [@media(min-width:1200px)]:grid-cols-[1.2fr_0.95fr_1.1fr] [@media(min-width:1200px)]:gap-x-[4vw]",
            )}
          >
            <div className="[@media(min-width:1200px)]:contents">
              <h3 className="text-balance font-headline text-[clamp(3rem,14vw,5rem)] font-extrabold leading-[0.95] tracking-[-0.05em] md:text-[clamp(2.75rem,7vw,6.75rem)] [@media(min-width:1200px)]:text-[clamp(4.375rem,6.4vw,10.75rem)]">
                {band.title}
              </h3>
              <div>
                <p className="mt-[18px] max-w-[25em] text-[clamp(1.125rem,1.3vw,1.875rem)] [@media(min-width:1200px)]:mt-0">
                  {band.line}
                </p>
                <Link
                  href={band.href}
                  className={cn(
                    TEXT_LINK,
                    FOCUS_LIGHT,
                    "mt-4 text-[clamp(1rem,1.15vw,1.625rem)]",
                  )}
                >
                  {band.link} <Arrow />
                </Link>
              </div>
            </div>
            <div className="w-full max-w-[480px] md:justify-self-end [@media(min-width:1200px)]:max-w-none [@media(min-width:1800px)]:[zoom:1.25] [@media(min-width:2300px)]:[zoom:1.6]">
              {DEMOS[band.id]}
              <Illustration />
            </div>
          </div>
        </div>
      ))}
    </section>
  );
}
