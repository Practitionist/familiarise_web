"use client";

import { useState } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";
import { prorate } from "@/lib/payments/utils/money";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const SOURCES = [
  "They found you on Familiarise",
  "They came from your own link",
];

const inr = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

const SLIDER =
  "mt-3 h-8 w-full cursor-pointer accent-page-deep focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep";

export function EarningsExample({
  marketplaceBps,
  ownLinkBps,
}: Readonly<{ marketplaceBps: number; ownLinkBps: number }>) {
  const [price, setPrice] = useState(1500);
  const [sessions, setSessions] = useState(8);
  const [source, setSource] = useState(0);
  const bps = source === 1 ? ownLinkBps : marketplaceBps;
  const pricePaise = price * 100;
  // Settlement rounds the fee down on each sale, so round before multiplying.
  const feePaise = prorate(pricePaise, bps, 10_000) * sessions;
  const keepPaise = pricePaise * sessions - feePaise;

  return (
    <div className="grid w-full max-w-[1080px] gap-5 text-zinc-950 lg:grid-cols-[1.15fr_1fr]">
      <div className="min-w-0 rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)]">
        <label htmlFor="price" className="flex justify-between gap-4">
          <span>Price per session</span>
          <span className="whitespace-nowrap font-bold">{inr(pricePaise)}</span>
        </label>
        <input
          id="price"
          type="range"
          min={500}
          max={5000}
          step={100}
          value={price}
          aria-valuetext={inr(pricePaise)}
          onChange={(e) => setPrice(Number(e.target.value))}
          className={SLIDER}
        />
        <label htmlFor="sessions" className="mt-6 flex justify-between gap-4">
          <span>Sessions a month</span>
          <span className="font-bold">{sessions}</span>
        </label>
        <input
          id="sessions"
          type="range"
          min={1}
          max={40}
          value={sessions}
          onChange={(e) => setSessions(Number(e.target.value))}
          className={SLIDER}
        />
        {marketplaceBps !== ownLinkBps && (
          <PickerTabs
            label="How the buyer found you"
            options={SOURCES}
            selected={source}
            onSelect={setSource}
            className="mt-6 flex flex-wrap gap-2.5"
            optionClassName="rounded-full border-2 border-page-deep px-5 py-3 font-semibold"
            selectedClassName="bg-page-deep text-white"
          />
        )}
      </div>
      <div
        aria-live="polite"
        className="flex min-w-0 flex-col justify-center rounded-[20px] bg-page-soft p-[clamp(1.5rem,3vw,2.5rem)]"
      >
        <p className="font-semibold">You keep, a month</p>
        <p className="whitespace-nowrap font-headline text-[clamp(2.75rem,6vw,4.75rem)] font-extrabold leading-none tracking-[-0.045em]">
          {inr(keepPaise)}
        </p>
        <p className="mt-4">
          Platform fee: {bps / 100}%, which is{" "}
          <span className="whitespace-nowrap">{inr(feePaise)}</span>.
        </p>
        <p className="mt-2">
          Tax deducted at source, where the law requires it, is separate.
        </p>
      </div>
    </div>
  );
}
