"use client";

import { useState } from "react";

import { TAX_CONSTANTS } from "@/lib/payments/payouts/constants";
import { buyerDisplayPricePaise } from "@/lib/payments/pricing/display-price";
import { prorate } from "@/lib/payments/utils/money";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const MIN_RUPEES = 500;
const MAX_RUPEES = 5000;

function inr(paise: number): string {
  return formatCurrencyAmountDroppingZeroFraction(paise, "INR");
}

function Line({
  term,
  amount,
  total,
}: Readonly<{ term: string; amount: number; total?: boolean }>) {
  return (
    <div
      className={
        total
          ? "flex flex-wrap items-baseline justify-between gap-x-4 border-t-[1.5px] border-page-line pt-4"
          : "flex flex-wrap items-baseline justify-between gap-x-4 pb-4"
      }
    >
      <dt className={total ? "font-bold" : undefined}>{term}</dt>
      <dd
        className={
          total
            ? "whitespace-nowrap font-headline text-4xl font-extrabold tracking-[-0.04em] md:text-5xl"
            : "whitespace-nowrap text-xl font-semibold"
        }
      >
        {inr(amount)}
      </dd>
    </div>
  );
}

/** An illustrative price, split the way settlement splits it. */
export function PriceSplit({
  marketplaceBps,
  marketplaceFeePct,
  gstRegistered,
}: Readonly<{
  marketplaceBps: number;
  marketplaceFeePct: string;
  gstRegistered: boolean;
}>) {
  const [rupees, setRupees] = useState(1000);
  const list = rupees * 100;
  const total = buyerDisplayPricePaise(list, gstRegistered);
  // The settlement's own floor(list × bps / 10 000).
  const fee = prorate(list, marketplaceBps, 10_000);
  const feeWidth = `${marketplaceBps / 100}%`;
  return (
    <div className="w-full max-w-[980px] rounded-[28px] bg-white p-[clamp(1.25rem,4vw,3rem)] text-zinc-950">
      <h2 className="font-headline text-[clamp(1.75rem,3vw,2.75rem)] font-extrabold leading-[1.05] tracking-[-0.04em]">
        Where your money goes
      </h2>
      <label htmlFor="list-price" className="mt-6 block text-lg font-semibold">
        Listed price <span className="whitespace-nowrap">{inr(list)}</span>
      </label>
      <input
        id="list-price"
        type="range"
        min={MIN_RUPEES}
        max={MAX_RUPEES}
        step={100}
        value={rupees}
        aria-valuetext={inr(list)}
        onChange={(event) => setRupees(Number(event.target.value))}
        className="h-11 w-full accent-page-deep focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep"
      />
      <div aria-live="polite">
        <div className="mt-6 grid gap-8 md:grid-cols-2 md:gap-12">
          <div>
            <h3 className="mb-4 text-xl font-bold">What you pay</h3>
            <dl>
              <Line
                term={
                  gstRegistered ? "Listed price, before GST" : "Listed price"
                }
                amount={list}
              />
              {gstRegistered && (
                <Line
                  term={`GST at ${TAX_CONSTANTS.GST_RATE}%`}
                  amount={total - list}
                />
              )}
              <Line term="Total" amount={total} total />
            </dl>
          </div>
          <div>
            <h3 className="mb-4 text-xl font-bold">What the expert receives</h3>
            <dl>
              <Line term={`Platform fee, ${marketplaceFeePct}%`} amount={fee} />
              <Line term="Expert’s share" amount={list - fee} total />
            </dl>
          </div>
        </div>
      </div>
      <div
        aria-hidden="true"
        className="mt-8 flex h-6 overflow-hidden rounded-full bg-page-deep"
      >
        <div className="ml-auto bg-page-line" style={{ width: feeWidth }} />
      </div>
      <p className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-sm font-semibold">
        <span className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-3 rounded-full bg-page-deep"
          />
          <span>Expert’s share of the listed price</span>
        </span>
        <span className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-3 rounded-full bg-page-line"
          />
          <span>Platform fee</span>
        </span>
      </p>
    </div>
  );
}
