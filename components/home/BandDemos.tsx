"use client";

import { useEffect, useState } from "react";

import { cn } from "@/utils/tailwind";

const LENGTH = 60 * 60;
const START = 23 * 60 + 41;

const clock = (seconds: number) =>
  `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

export function CallDemo() {
  const [seconds, setSeconds] = useState(START);
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(
      () => setSeconds((now) => (now >= LENGTH ? 0 : now + 1)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div className="overflow-hidden rounded-3xl bg-[#0b0b10] shadow-2xl">
      <div className="relative grid h-[210px] place-items-center bg-[#17171f]">
        <span className="rounded-full bg-white px-5 py-3 font-bold text-[#1b45b4]">
          Your expert
        </span>
        <span className="absolute bottom-3.5 right-3.5 grid h-[66px] w-24 place-items-center rounded-xl bg-[#6a1030] text-sm font-bold">
          You
        </span>
      </div>
      <div className="px-[22px] pb-5 pt-[18px]">
        <p className="mb-3.5 font-headline text-[3.5rem] font-extrabold tabular-nums leading-none">
          {clock(seconds)}{" "}
          <small className="text-xl text-[#bdbdc8]">of 60:00</small>
        </p>
        <span className="block h-1.5 overflow-hidden rounded-full bg-white/20">
          <span
            className="block h-full bg-white"
            style={{ width: `${(seconds / LENGTH) * 100}%` }}
          />
        </span>
        <p className="mt-3.5 text-[0.9375rem] font-semibold">Mock interview</p>
      </div>
    </div>
  );
}

const QUESTIONS = [
  {
    text: "How do you pick the first assumption?",
    note: "On screen now",
    votes: 14,
    card: "bg-white",
  },
  {
    text: "Is it fine to round this hard?",
    note: "Hand raised",
    votes: 9,
    card: "ml-7 bg-[#ffd6ea]",
  },
];

export function QuestionsDemo() {
  const [voted, setVoted] = useState<string[]>([]);
  return (
    <ul className="space-y-3">
      {QUESTIONS.map((question) => {
        const on = voted.includes(question.text);
        return (
          <li
            key={question.text}
            className={cn(
              "flex items-center gap-3.5 rounded-[18px] p-3.5 text-[#1d0720]",
              question.card,
            )}
          >
            <button
              type="button"
              aria-pressed={on}
              onClick={() =>
                setVoted((now) =>
                  on
                    ? now.filter((text) => text !== question.text)
                    : [...now, question.text],
                )
              }
              className={cn(
                "min-h-14 min-w-14 flex-none rounded-xl border-2 border-[#2b0a2e] font-extrabold tabular-nums focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#2b0a2e]",
                on && "bg-[#2b0a2e] text-white",
              )}
            >
              <span aria-hidden="true">▲ </span>
              {question.votes + (on ? 1 : 0)}
              <span className="sr-only"> upvotes: {question.text}</span>
            </button>
            <span>
              <b className="block">{question.text}</b>
              <small className="mt-0.5 block text-sm text-[#5c2a5f]">
                {question.note}
              </small>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
