"use client";

import { useState } from "react";

import {
  DISPLAY,
  FOCUS_LIGHT,
  SCROLL_MARGIN,
  SILVER,
} from "@/components/explore/details/styles";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { MAKEUP_WINDOW_DAYS } from "@/lib/booking/misses";
import {
  PLATFORM_DEFAULT_TERMS,
  quoteClassSeatRefund,
} from "@/lib/payments/operations/cancellation-policy";
import {
  REFUND_POLICY_COPY,
  tierLines,
} from "@/lib/payments/operations/refund-policy-copy";
import { cn } from "@/utils/tailwind";

const NOTICES = [
  { label: "3 days", hours: 72 },
  { label: "24 hours", hours: 24 },
  { label: "12 hours", hours: 12 },
  { label: "2 hours", hours: 2 },
  { label: "1 hour", hours: 1 },
  { label: "10 minutes", hours: 1 / 6 },
];

/** One session's refund at this notice, quoted by the code that pays it. */
function quoteOneSession(pricePaise: number, hours: number) {
  return quoteClassSeatRefund({
    policy: PLATFORM_DEFAULT_TERMS,
    isExpertInitiated: false,
    remaining: [{ startsAtMs: hours * 3_600_000, pricePaise }],
    neverScheduledPaise: 0,
    refundablePaise: pricePaise,
    nowMs: 0,
  });
}

/** What a learner who leaves a class gets back, session by session. */
export function ClassRefunds({
  pricePaise,
  totalSessions,
  lateJoin,
}: Readonly<{
  pricePaise: number;
  totalSessions: number;
  lateJoin: boolean;
}>) {
  const [hours, setHours] = useState(NOTICES[0].hours);
  const { formatBuyerPrice } = useBuyerPrice();
  const sessionPaise =
    totalSessions > 0 ? Math.floor(pricePaise / totalSessions) : 0;
  const quote = quoteOneSession(sessionPaise, hours);
  const rules = [
    "There’s no free cancellation period for a class. The steps above apply to each session still to come.",
    REFUND_POLICY_COPY.classSeries,
    REFUND_POLICY_COPY.hostCancelEvent,
    `A session the teacher cancels is made up within ${MAKEUP_WINDOW_DAYS} days, or refunded.`,
    ...(lateJoin
      ? ["If you join late, you pay only for sessions that haven’t started."]
      : []),
  ];
  return (
    <section
      id="refunds"
      aria-labelledby="refunds-heading"
      className={cn(
        SCROLL_MARGIN,
        "relative isolate mt-[clamp(3rem,5vw,5.25rem)] rounded-[28px] bg-black p-[clamp(1.375rem,3.4vw,3rem)] text-white",
      )}
    >
      <h2
        id="refunds-heading"
        className={cn(
          DISPLAY,
          "mb-4 text-balance text-[clamp(2.25rem,3.6vw,4.5rem)] leading-none",
        )}
      >
        What do I <span className={SILVER}>get back?</span>
      </h2>
      <div className="grid gap-x-12 gap-y-8 [@media(min-width:1700px)]:grid-cols-2">
        <div>
          <p className="max-w-[34em]">
            Leave any time. Each session still to come is refunded by how early
            you leave before it. Choose how long before a session.
          </p>
          <div
            role="group"
            aria-label="How long before the session"
            className="mt-5 flex flex-wrap gap-2"
          >
            {NOTICES.map((notice) => (
              <button
                key={notice.label}
                type="button"
                aria-pressed={notice.hours === hours}
                onClick={() => setHours(notice.hours)}
                className={cn(
                  "min-h-[2.875rem] rounded-full border-2 px-4 text-[0.9375rem] font-semibold",
                  FOCUS_LIGHT,
                  notice.hours === hours
                    ? "border-white bg-white text-zinc-950"
                    : "border-white/40",
                )}
              >
                {notice.label}
              </button>
            ))}
          </div>
          <div aria-live="polite" className="mt-7">
            <p
              className={cn(
                DISPLAY,
                SILVER,
                "whitespace-nowrap pb-2 text-[clamp(5.5rem,11vw,11rem)] leading-none",
              )}
            >
              {quote.tierRefundPct}%
            </p>
            {sessionPaise > 0 && (
              <p className="text-balance font-headline text-[clamp(1.375rem,2vw,2rem)] font-extrabold leading-tight">
                {formatBuyerPrice(quote.refundPaise)} back of the{" "}
                {formatBuyerPrice(sessionPaise)} for that session
              </p>
            )}
          </div>
          <ul className="mt-6 space-y-1 border-t-2 border-white/30 pt-4 text-[0.9375rem]">
            {tierLines(PLATFORM_DEFAULT_TERMS.tiers).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
        <ul className="self-start">
          {rules.map((rule) => (
            <li
              key={rule}
              className="border-t-[1.5px] border-white/20 py-4 last:border-b-[1.5px]"
            >
              {rule}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
