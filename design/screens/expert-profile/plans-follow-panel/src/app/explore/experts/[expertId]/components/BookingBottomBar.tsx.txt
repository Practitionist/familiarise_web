"use client";

import { useEffect, useState } from "react";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { PRIMARY } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";
/** The booking card itself, where Book lands. */
export const BOOKING_CARD_ID = "booking-card";

/** The booking panel's heading, focused when there is nowhere better to land. */
export const BOOKING_PANEL_HEADING_ID = "booking-panel-heading";

/** Scrolls to the booking card and moves focus to its chosen plan. */
export function bringPanelIntoView() {
  const card = document.getElementById(BOOKING_CARD_ID);
  card?.scrollIntoView({ behavior: "smooth", block: "start" });
  const target =
    card?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
    document.getElementById(BOOKING_PANEL_HEADING_ID);
  target?.focus({ preventScroll: true });
}

/**
 * Below `lg`, a bar fixed to the bottom of the screen naming the selected plan
 * and its price. Its button scrolls to the booking card and moves focus into it.
 * Hidden while the card, or the site footer it would cover, is on screen.
 */
export function BookingBottomBar({
  plan,
  action = "See times",
}: Readonly<{
  plan: { title: string; pricePaise: number; length?: string } | null;
  action?: string;
}>) {
  const { formatBuyerPrice } = useBuyerPrice();
  const [covered, setCovered] = useState(false);
  const hasPlan = plan !== null;

  useEffect(() => {
    if (!hasPlan) return;
    const targets = [
      document.getElementById(BOOKING_CARD_ID),
      document.querySelector("footer"),
    ].filter((el): el is HTMLElement => el !== null);
    if (targets.length === 0) return;
    const inView = new Set<Element>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) inView.add(entry.target);
        else inView.delete(entry.target);
      }
      setCovered(inView.size > 0);
    });
    for (const target of targets) observer.observe(target);
    return () => observer.disconnect();
  }, [hasPlan]);

  if (!plan || covered) return null;

  return (
    <div className="fixed inset-x-0 bottom-0 z-40 border-t-[1.5px] border-page-line bg-white pb-[env(safe-area-inset-bottom)] text-zinc-950 shadow-[0_-8px_24px_#0002] lg:hidden">
      <div className="flex items-center justify-between gap-3.5 px-4 py-2.5 md:px-8">
        <div className="min-w-0">
          <p className="whitespace-nowrap font-headline text-[1.625rem] font-extrabold leading-tight">
            {formatBuyerPrice(plan.pricePaise)}
          </p>
          <p className="flex gap-1 text-[0.8125rem]">
            <span title={plan.title} className="truncate">
              {plan.title}
            </span>
            {plan.length && (
              <span className="whitespace-nowrap">· {plan.length}</span>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={bringPanelIntoView}
          className={cn(PRIMARY, "min-h-12 whitespace-nowrap px-5")}
        >
          {action}
        </button>
      </div>
    </div>
  );
}
