"use client";

import { useState } from "react";

import { Stage } from "@/components/marketing/Hero";
import { HEADING, LEAD, WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { PRICE_PER_SESSION, SESSIONS } from "../data";

const LAST_JOIN = 4;

const rupees = (amount: number) => `₹${amount.toLocaleString("en-IN")}`;

/** The example timetable and the late-joining price, driven by one slider. */
export function LateJoin() {
  const [from, setFrom] = useState(3);
  const total = SESSIONS.length;
  const left = total - from + 1;
  return (
    <>
      <Stage caption="An example class. Move the slider below and watch it change.">
        <div className="w-full max-w-[980px] rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)] text-zinc-950 shadow-[0_24px_70px_rgba(0,0,0,0.2)]">
          <div className="flex flex-wrap justify-between gap-4">
            <div>
              <h2 className="text-2xl font-bold md:text-[1.75rem]">
                Writing that gets read
              </h2>
              <p>Mondays, 7:00 to 8:00 pm · {total} sessions</p>
            </div>
            <p className="whitespace-nowrap text-[1.75rem] font-bold">
              {rupees(total * PRICE_PER_SESSION)}
            </p>
          </div>
          <ol className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-4">
            {SESSIONS.map((session, i) => {
              const gone = i < from - 1;
              return (
                <li
                  key={session.date}
                  className={cn(
                    "flex min-h-[7.375rem] min-w-0 flex-col justify-between gap-2 rounded-[14px] p-4",
                    gone
                      ? "bg-zinc-100 text-zinc-600 line-through"
                      : "bg-page-soft",
                  )}
                >
                  <span className="text-sm">{session.date}</span>
                  <span className="font-bold">{session.topic}</span>
                  {gone && <span className="sr-only">Already started</span>}
                </li>
              );
            })}
          </ol>
        </div>
      </Stage>
      <section className="py-[clamp(4.25rem,8.5vw,8rem)]">
        <div
          className={cn(
            WRAP,
            "grid items-center gap-10 lg:grid-cols-[1fr_1.15fr] lg:gap-[6vw]",
          )}
        >
          <div className="min-w-0">
            <h2 className={HEADING}>Found it late? You pay for what’s left.</h2>
            <p className={cn(LEAD, "mt-5")}>
              Where a class allows late joining, the price covers only the
              sessions that haven’t started.
            </p>
            <label
              htmlFor="join-from"
              className="mt-8 block text-lg font-semibold"
            >
              Join from session {from}
            </label>
            <input
              id="join-from"
              type="range"
              min={1}
              max={LAST_JOIN}
              value={from}
              onChange={(event) => setFrom(Number(event.target.value))}
              className="h-11 w-full accent-page-deep focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep"
            />
          </div>
          <div
            aria-live="polite"
            className="min-w-0 rounded-[28px] bg-page-soft p-[clamp(1.5rem,4vw,3.75rem)]"
          >
            <p className="whitespace-nowrap font-headline text-[clamp(4.5rem,11vw,10.625rem)] font-extrabold leading-[0.9] tracking-[-0.045em]">
              {rupees(left * PRICE_PER_SESSION)}
            </p>
            <p className={cn(LEAD, "mt-4")}>
              {from === 1
                ? `All ${total} sessions, at the full price.`
                : `Sessions ${from} to ${total}. That’s ${left} of ${total}.`}
            </p>
          </div>
        </div>
      </section>
    </>
  );
}
