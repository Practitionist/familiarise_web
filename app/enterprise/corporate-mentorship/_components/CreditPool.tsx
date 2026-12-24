"use client";

import { useState } from "react";

import { cn } from "@/utils/tailwind";

const BUDGET = 150_000;

const SESSIONS = [
  { who: "Engineer", what: "system design call", price: 2_400 },
  { who: "New manager", what: "monthly mentorship", price: 14_000 },
  { who: "Designer", what: "portfolio review", price: 1_800 },
  { who: "Sales lead", what: "negotiation practice", price: 3_000 },
];

const rupees = (amount: number) => `₹${amount.toLocaleString("en-IN")}`;

export function CreditPool() {
  const [added, setAdded] = useState<ReadonlySet<string>>(() => new Set());

  const toggle = (who: string) =>
    setAdded((current) => {
      const next = new Set(current);
      if (!next.delete(who)) next.add(who);
      return next;
    });

  const spent = SESSIONS.reduce(
    (total, s) => (added.has(s.who) ? total + s.price : total),
    0,
  );

  return (
    <div className="w-full min-w-0 max-w-[980px] rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)] text-zinc-950">
      <div aria-live="polite">
        <p className="text-lg">Left in the pool</p>
        <p className="whitespace-nowrap font-headline text-[clamp(2.5rem,7vw,4.5rem)] font-extrabold leading-tight tracking-[-0.045em]">
          {rupees(BUDGET - spent)}
        </p>
        <p className="text-zinc-600">
          of <span className="whitespace-nowrap">{rupees(BUDGET)}</span>
        </p>
      </div>
      <div
        aria-hidden
        className="mt-4 h-4 overflow-hidden rounded-full bg-page-soft"
      >
        <div
          className="h-full rounded-full bg-page-deep transition-[width] duration-300 motion-reduce:transition-none"
          style={{ width: `${((BUDGET - spent) / BUDGET) * 100}%` }}
        />
      </div>
      <p className="mt-7 font-semibold">Tap a session to add or remove it</p>
      <div
        role="group"
        aria-label="Example sessions"
        className="mt-3 grid gap-2.5 md:grid-cols-2"
      >
        {SESSIONS.map((s) => (
          <button
            key={s.who}
            type="button"
            aria-pressed={added.has(s.who)}
            onClick={() => toggle(s.who)}
            className={cn(
              "flex items-center justify-between gap-4 rounded-[14px] border-2 border-page-deep px-4 py-3.5 text-left focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep",
              added.has(s.who) && "bg-page-deep text-white",
            )}
          >
            <span>
              <span className="block font-bold">{s.who}</span>
              {s.what}
            </span>
            <span className="whitespace-nowrap font-bold">
              {rupees(s.price)}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
