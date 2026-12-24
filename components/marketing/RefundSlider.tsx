"use client";

import { useState } from "react";

import {
  PLATFORM_DEFAULT_TERMS,
  computeRefundPct,
} from "@/lib/payments/operations/cancellation-policy";

import { LEAD } from "./Section";

const MAX_HOURS = 48;

/** The one-to-one refund ladder, read from the same rule the refund uses. */
export function RefundSlider() {
  const [hours, setHours] = useState(30);
  const percent = computeRefundPct(PLATFORM_DEFAULT_TERMS, hours, false);
  return (
    <div className="grid items-end gap-8 lg:grid-cols-[1.15fr_1fr] lg:gap-[6vw]">
      <p
        aria-live="polite"
        className="font-headline text-[clamp(6.25rem,16vw,15rem)] font-extrabold leading-[0.85] tracking-[-0.045em]"
      >
        {percent}%
      </p>
      <div>
        <label htmlFor="refund-hours" className="text-xl font-semibold">
          Cancel {hours === 1 ? "1 hour" : `${hours} hours`} before
        </label>
        <input
          id="refund-hours"
          type="range"
          min={0}
          max={MAX_HOURS}
          value={hours}
          onChange={(event) => setHours(Number(event.target.value))}
          className="h-11 w-full accent-white"
        />
        <p className={LEAD}>
          If your expert cancels, you get 100% back at any time. If they
          don&apos;t turn up, you get 100% once we confirm it, usually after a
          48-hour check.
        </p>
      </div>
    </div>
  );
}
