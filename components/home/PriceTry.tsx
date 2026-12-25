"use client";

import { useState } from "react";

const rupees = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

/** Lets a would-be expert see their own price the way a learner would. */
export function PriceTry() {
  const [price, setPrice] = useState(1200);
  return (
    <div className="border-y-[1.5px] border-[#8d8891] py-[clamp(1.375rem,2.4vw,3.25rem)]">
      <label
        htmlFor="try-price"
        className="block font-semibold md:text-[clamp(1.0625rem,1.2vw,1.75rem)]"
      >
        Try a price for a 60 minute call
      </label>
      <input
        id="try-price"
        type="range"
        min={300}
        max={6000}
        step={100}
        value={price}
        onChange={(event) => setPrice(Number(event.target.value))}
        className="h-11 w-full accent-page-deep"
      />
      <div className="mt-2.5 flex items-center gap-3.5 rounded-[18px] bg-white p-[clamp(1rem,1.6vw,2.25rem)] shadow-xl">
        <span
          aria-hidden="true"
          className="grid h-[54px] w-[54px] flex-none place-items-center rounded-full bg-page-deep text-sm font-bold text-white"
        >
          You
        </span>
        <span>
          <b className="block">Your name</b>
          <small className="block text-sm text-zinc-600">
            What learners see
          </small>
        </span>
        <output
          htmlFor="try-price"
          className="ml-auto whitespace-nowrap text-[clamp(1.875rem,2.8vw,4.25rem)] font-extrabold tabular-nums"
        >
          {rupees.format(price)}
        </output>
      </div>
    </div>
  );
}
