"use client";

import { useState, type FormEvent } from "react";

import {
  DISPLAY,
  FOCUS_LIGHT,
  SCROLL_MARGIN,
  SILVER,
} from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

const SAMPLES = [
  { id: 1, text: "Can you give an example?", votes: 12, mine: false },
  { id: 2, text: "Where should a beginner start?", votes: 8, mine: false },
  { id: 3, text: "What would you do differently now?", votes: 5, mine: false },
];

const BUTTON = `min-h-[2.875rem] rounded-full border-2 border-white/40 px-4 font-semibold aria-pressed:border-white aria-pressed:bg-white aria-pressed:text-zinc-950 ${FOCUS_LIGHT}`;

/** A drawing of the webinar room that answers to taps; nothing in it is sent. */
export function LiveRoom() {
  const [questions, setQuestions] = useState(SAMPLES);
  const [draft, setDraft] = useState("");
  const [hand, setHand] = useState(false);
  const [onScreen, setOnScreen] = useState("The host puts a question here.");
  const ranked = [...questions].sort((a, b) => b.votes - a.votes);

  const ask = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setQuestions([
      ...questions,
      { id: questions.length + 1, text, votes: 1, mine: true },
    ]);
    setDraft("");
  };
  const vote = (id: number) =>
    setQuestions(
      questions.map((q) =>
        q.id === id
          ? { ...q, mine: !q.mine, votes: q.votes + (q.mine ? -1 : 1) }
          : q,
      ),
    );

  return (
    <section
      id="room"
      aria-labelledby="room-heading"
      className={cn(
        SCROLL_MARGIN,
        "mt-[clamp(3rem,5vw,5.25rem)] rounded-[28px] bg-black p-[clamp(1.375rem,3.4vw,3rem)] text-white",
      )}
    >
      <h2
        id="room-heading"
        className={cn(
          DISPLAY,
          "mb-3 text-balance text-[clamp(2rem,3vw,4rem)] leading-none",
        )}
      >
        What the live room <span className={SILVER}>is like</span>
      </h2>
      <p>An illustration with sample questions. Try it: nothing is sent.</p>
      <div className="mt-6 grid gap-x-10 gap-y-6 xl:grid-cols-2 xl:items-start">
        <div>
          <div
            aria-live="polite"
            className="rounded-[18px] border-[1.5px] border-zinc-600 bg-zinc-900 p-5"
          >
            <p className="text-sm text-zinc-400">On screen now</p>
            <p className="mt-1.5 break-words font-headline text-[clamp(1.5rem,2.6vw,2.125rem)] font-extrabold leading-tight">
              {onScreen}
            </p>
            <p className="mt-3.5 border-t border-zinc-600 pt-3 font-bold">
              {hand
                ? "Your hand is up. The host can see it."
                : "You’re watching. Your camera and mic are off."}
            </p>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={hand}
              onClick={() => setHand(!hand)}
              className={BUTTON}
            >
              {hand ? "Lower hand" : "Raise hand"}
            </button>
            <button
              type="button"
              onClick={() => setOnScreen(ranked[0].text)}
              className={BUTTON}
            >
              Host: show the top question
            </button>
          </div>
          <p className="mt-4 text-sm text-zinc-400">
            You can’t send camera or mic unless the host brings you on stage.
          </p>
        </div>
        <div>
          <form onSubmit={ask}>
            <label
              htmlFor="room-question"
              className="mb-1.5 block font-semibold"
            >
              Ask a question
            </label>
            <div className="flex flex-wrap gap-2">
              <input
                id="room-question"
                value={draft}
                maxLength={120}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="Type your question"
                className={cn(
                  "min-h-[3.25rem] min-w-0 flex-1 rounded-xl border-[1.5px] border-zinc-500 bg-white px-3.5 text-zinc-950",
                  FOCUS_LIGHT,
                )}
              />
              <button
                type="submit"
                className={cn(
                  "min-h-[3.25rem] rounded-[14px] bg-white px-5 font-bold text-zinc-950",
                  FOCUS_LIGHT,
                )}
              >
                Ask
              </button>
            </div>
          </form>
          <ul aria-label="Questions, most upvoted first" className="mt-2">
            {ranked.map((q) => (
              <li
                key={q.id}
                className="flex items-center gap-3.5 border-t-[1.5px] border-zinc-800 py-3 last:border-b-[1.5px]"
              >
                <button
                  type="button"
                  aria-pressed={q.mine}
                  aria-label={`Upvote: ${q.text} (${q.votes} votes)`}
                  onClick={() => vote(q.id)}
                  className={cn(
                    "min-h-14 w-16 flex-none rounded-xl border-[1.5px] border-white/40 font-bold leading-tight aria-pressed:bg-white aria-pressed:text-zinc-950",
                    FOCUS_LIGHT,
                  )}
                >
                  ▲<br />
                  {q.votes}
                </button>
                <p className="min-w-0 break-words">{q.text}</p>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
