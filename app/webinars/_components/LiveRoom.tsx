"use client";

import Image from "next/image";
import { useState } from "react";

import { cn } from "@/utils/tailwind";

import { QUESTIONS } from "../data";

const FOCUS =
  "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white";

/** An illustration of the webinar room: the top voted question goes on screen. */
export function LiveRoom() {
  const [voted, setVoted] = useState<string[]>([]);
  const [handUp, setHandUp] = useState(false);
  const questions = QUESTIONS.map((question) => {
    const mine = voted.includes(question.text);
    return { ...question, mine, votes: question.votes + (mine ? 1 : 0) };
  });
  const onScreen = questions.reduce(
    (top, question) => (question.votes > top.votes ? question : top),
    questions[0],
  );

  const vote = (text: string) =>
    setVoted((current) =>
      current.includes(text)
        ? current.filter((item) => item !== text)
        : [...current, text],
    );

  return (
    <div className="grid w-full max-w-[980px] overflow-hidden rounded-[20px] bg-[#160518] text-white shadow-[0_24px_70px_rgba(0,0,0,0.2)] md:grid-cols-[1.7fr_1fr]">
      <div className="relative isolate flex min-h-[18.75rem] min-w-0 flex-col items-start justify-between gap-6 bg-[#d85b9b] p-6 md:min-h-[29.375rem]">
        <Image
          src="/images/marketing/room.webp"
          alt="People at tables in a room with tall windows"
          fill
          sizes="(min-width: 768px) 620px, 92vw"
          className="-z-10 object-cover mix-blend-multiply"
        />
        <span className="rounded-lg bg-[#d61f74] px-3 py-1 font-bold">
          Live
        </span>
        <p
          aria-live="polite"
          className="max-w-[90%] rounded-[14px] bg-white px-5 py-4 text-lg font-semibold text-[#1b061d]"
        >
          {onScreen.text}
        </p>
      </div>
      <div className="min-w-0 p-[1.375rem]">
        <h2 className="text-xl font-bold">Questions</h2>
        <ul>
          {questions.map((question) => (
            <li key={question.text} className="border-b border-white/20">
              <button
                type="button"
                aria-pressed={question.mine}
                onClick={() => vote(question.text)}
                className={cn(
                  "grid w-full grid-cols-[3.25rem_1fr] items-center gap-3 py-3 text-left",
                  FOCUS,
                )}
              >
                <span
                  className={cn(
                    "rounded-[10px] border-[1.5px] py-2 text-center font-bold",
                    question.mine
                      ? "border-[#ff5fa8] bg-[#ff5fa8] text-[#1b061d]"
                      : "border-white/40",
                  )}
                >
                  {question.votes}
                  <span className="sr-only"> votes:</span>
                </span>
                <span>{question.text}</span>
              </button>
            </li>
          ))}
        </ul>
        <button
          type="button"
          aria-pressed={handUp}
          onClick={() => setHandUp((up) => !up)}
          className={cn(
            "mt-4 w-full rounded-xl bg-white p-3.5 font-bold text-[#1b061d]",
            FOCUS,
          )}
        >
          {handUp ? "Your hand is up" : "Raise your hand"}
        </button>
      </div>
    </div>
  );
}
