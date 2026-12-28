"use client";

import Link from "next/link";
import { useState } from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import type { WayId } from "./data";
import { BUTTON, FOCUS_LIGHT, PAD, SectionHead } from "./ui";

const QUESTIONS = [
  {
    name: "what",
    legend: "What do you want?",
    options: [
      ["answer", "An answer about my own situation"],
      ["subject", "To learn a subject"],
      ["topic", "A look at a topic"],
    ],
  },
  {
    name: "length",
    legend: "How long are you in this for?",
    options: [
      ["once", "One sitting"],
      ["weeks", "A few weeks or more"],
    ],
  },
  {
    name: "when",
    legend: "Live, or in your own time?",
    options: [
      ["live", "Live, with a person"],
      ["own", "In my own time"],
    ],
  },
] as const;

type Answers = Record<(typeof QUESTIONS)[number]["name"], string>;

const SUGGESTIONS: Record<
  WayId,
  {
    name: string;
    text: string;
    facts: string[];
    action: string;
    href: string;
    ground: string;
    ink: string;
  }
> = {
  call: {
    name: "One-to-one call",
    text: "A private video call about your own situation. Bring your questions and any documents.",
    facts: ["Recorded only if you both agree", "Move it up to twice"],
    action: "Find someone to call",
    href: "/explore/experts",
    ground: "bg-[#1b45b4]",
    ink: "text-[#1b45b4]",
  },
  mentorship: {
    name: "Mentorship",
    text: "The same person over weeks or months, with a plan you both follow.",
    facts: ["Chat for the whole plan", "A trial call, where offered"],
    action: "See mentorship",
    href: "/mentorship",
    ground: "bg-[#6a1030]",
    ink: "text-[#6a1030]",
  },
  classes: {
    name: "A class",
    text: "A group, set dates and a teacher. You can ask questions live.",
    facts: [
      "Set dates, shown up front",
      "A session the teacher cancels is made up within 14 days, or refunded",
    ],
    action: "Browse classes",
    href: "/classes",
    ground: "bg-[#14264f]",
    ink: "text-[#14264f]",
  },
  webinars: {
    name: "A webinar",
    text: "One live session in your browser. Ask and upvote questions.",
    facts: [
      "Some are free",
      "One sitting",
      "A waitlist, where the host turns it on",
    ],
    action: "Browse webinars",
    href: "/webinars",
    ground: "bg-[#2b0a2e]",
    ink: "text-[#2b0a2e]",
  },
  products: {
    name: "A digital product",
    text: "Guides, templates or videos you go through when it suits you.",
    facts: ["Some are free", "One payment", "Stays in your library"],
    action: "Browse products",
    href: "/digital-products",
    ground: "bg-[#1c1a17]",
    ink: "text-[#1c1a17]",
  },
};

function suggest({ what, length, when }: Answers): WayId {
  if (when === "own") return "products";
  if (what === "answer") return length === "once" ? "call" : "mentorship";
  if (what === "topic" && length === "once") return "webinars";
  return "classes";
}

export function PickerSection() {
  const [answers, setAnswers] = useState<Answers>({
    what: "answer",
    length: "once",
    when: "live",
  });
  const pick = SUGGESTIONS[suggest(answers)];

  return (
    <section aria-labelledby="which-kind" className={cn(PAD, "bg-page-soft")}>
      <SectionHead id="which-kind" title="Not sure which kind?">
        <p>Answer three questions and we’ll suggest one.</p>
      </SectionHead>
      <div
        className={cn(
          WRAP,
          "grid items-start gap-[6vw] md:grid-cols-[1.25fr_1fr]",
        )}
      >
        <form onSubmit={(event) => event.preventDefault()}>
          {QUESTIONS.map((question) => (
            <fieldset
              key={question.name}
              className="border-t-[1.5px] border-page-line py-[clamp(1.375rem,2.2vw,3.25rem)]"
            >
              <legend className="float-left mb-3.5 w-full text-[clamp(1.1875rem,1.5vw,2.125rem)] font-bold">
                {question.legend}
              </legend>
              <div className="clear-both flex flex-wrap gap-2.5">
                {question.options.map(([value, label]) => (
                  <label key={value} className="relative">
                    <input
                      type="radio"
                      name={question.name}
                      value={value}
                      checked={answers[question.name] === value}
                      onChange={() =>
                        setAnswers((now) => ({
                          ...now,
                          [question.name]: value,
                        }))
                      }
                      className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0"
                    />
                    <span className="pointer-events-none flex min-h-[46px] items-center rounded-full border-2 border-page-deep bg-white px-[18px] py-2 text-[clamp(1rem,1.1vw,1.5rem)] font-semibold text-page-deep peer-checked:bg-page-deep peer-checked:text-white peer-focus-visible:outline peer-focus-visible:outline-[3px] peer-focus-visible:outline-offset-[3px] peer-focus-visible:outline-page-deep">
                      {label}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
        </form>
        <div
          aria-live="polite"
          className={cn(
            "rounded-[28px] p-[clamp(1.625rem,3.6vw,3.25rem)] text-white transition-colors md:sticky md:top-24 md:text-[clamp(1.0625rem,1.15vw,1.6875rem)]",
            pick.ground,
          )}
        >
          <p>Try this one</p>
          <h3 className="mb-4 mt-2 font-headline text-[clamp(2.5rem,4.4vw,6.75rem)] font-extrabold leading-none tracking-[-0.045em]">
            {pick.name}
          </h3>
          <p className="max-w-[34em]">{pick.text}</p>
          <ul className="mt-[22px]">
            {pick.facts.map((fact) => (
              <li
                key={fact}
                className="border-t-[1.5px] border-white/25 py-[11px] font-semibold"
              >
                {fact}
              </li>
            ))}
          </ul>
          <Link
            href={pick.href}
            className={cn(
              BUTTON,
              FOCUS_LIGHT,
              "mt-[18px] border-white bg-white",
              pick.ink,
            )}
          >
            {pick.action}
          </Link>
        </div>
      </div>
    </section>
  );
}
