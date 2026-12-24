"use client";

import { useState } from "react";

import { FOCUS_LIGHT, SILVER } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

/** The shape any call has, fitted to this one's length in whole minutes. */
function partsOf(total: number) {
  const step = total >= 30 ? 5 : 1;
  const share = (ratio: number) =>
    step * Math.max(1, Math.round((total * ratio) / step));
  const hello = share(0.1);
  const questions = share(0.2);
  const wrap = share(0.1);
  const parts = [
    {
      title: "Hello",
      minutes: hello,
      text: "Say where you are and what you’d like from the call.",
    },
    {
      title: "The main part",
      minutes: total - hello - questions - wrap,
      text: "Work through the thing you came with, in your own words.",
    },
    {
      title: "Your questions",
      minutes: questions,
      text: "Ask about whatever is still unclear.",
    },
    {
      title: "What next",
      minutes: wrap,
      text: "Agree what you’ll do after the call.",
    },
  ];
  return parts.map((part, index) => ({
    ...part,
    start: parts.slice(0, index).reduce((sum, p) => sum + p.minutes, 0),
  }));
}

const clock = (minutes: number) =>
  `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;

export function CallHour({ hours }: Readonly<{ hours: number }>) {
  const total = Math.round(hours * 60);
  const [picked, setPicked] = useState(1);
  if (!(total >= 10)) return null;
  const parts = partsOf(total);
  const part = parts[picked];
  return (
    <section
      aria-labelledby="hour-heading"
      className="mt-[clamp(2rem,3.4vw,3.5rem)] rounded-[30px] bg-black p-[clamp(1.25rem,3.4vw,2.75rem)] text-white"
    >
      <h2
        id="hour-heading"
        className="font-headline text-[clamp(2rem,3vw,4rem)] font-extrabold leading-none tracking-[-0.04em]"
      >
        What the {total === 60 ? "hour" : "call"}{" "}
        <span className={SILVER}>looks like</span>
      </h2>
      <p className="mt-3 max-w-[34em] text-zinc-300">
        An illustration of a typical call, not a fixed agenda. Pick a part to
        see what happens in it.
      </p>
      <div
        role="group"
        aria-label="Parts of the call"
        className="mt-7 flex flex-col gap-1 md:flex-row"
      >
        {parts.map((item, index) => (
          <button
            key={item.title}
            type="button"
            aria-pressed={index === picked}
            onClick={() => setPicked(index)}
            style={{ flexGrow: Math.max(item.minutes, total * 0.15) }}
            className={cn(
              FOCUS_LIGHT,
              "flex min-h-14 flex-none items-center gap-4 rounded-[14px] border-l-[5px] p-3 text-left text-sm font-semibold md:min-h-28 md:basis-0 md:flex-col md:items-start md:justify-between md:border-l-0 md:border-t-[5px]",
              index === picked
                ? "border-white bg-gradient-to-br from-white to-zinc-400 text-zinc-950"
                : "border-zinc-600 bg-zinc-900",
            )}
          >
            <b className="w-14 font-headline text-2xl font-extrabold leading-none">
              {clock(item.start)}
            </b>
            <span>{item.title}</span>
          </button>
        ))}
      </div>
      <p
        aria-live="polite"
        className="mt-4 min-h-[6rem] border-t-[1.5px] border-zinc-800 pt-4"
      >
        <b>
          {part.title} · {part.minutes} minutes
        </b>
        <br />
        {part.text}
      </p>
    </section>
  );
}
