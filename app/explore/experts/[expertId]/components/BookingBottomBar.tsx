"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
/** The profile's Sessions section: the portrait, then the booking card. */
export const BOOKING_PANEL_ID = "sessions";

/** The booking card itself, where Book lands: the portrait above it fills a phone's screen. */
export const BOOKING_CARD_ID = "booking-card";

/** The booking panel's heading, focused when Book has nowhere better to land. */
export const BOOKING_PANEL_HEADING_ID = "booking-panel-heading";

/**
 * Below `xl`, a bar fixed to the bottom of the screen naming the selected plan
 * and its price. Book scrolls to the booking card and moves focus into it.
 * Hidden while the card, or the site footer it would cover, is on screen.
 */
export function BookingBottomBar({
  plan,
}: Readonly<{ plan: { title: string; pricePaise: number } | null }>) {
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

  const book = () => {
    const card = document.getElementById(BOOKING_CARD_ID);
    card?.scrollIntoView({ behavior: "smooth", block: "start" });
    const target =
      card?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
      document.getElementById(BOOKING_PANEL_HEADING_ID);
    target?.focus({ preventScroll: true });
  };

  return (
    <div className="fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-zinc-950 pb-[env(safe-area-inset-bottom)] text-white xl:hidden">
      <div className="flex items-center gap-3 px-4 py-2.5 md:px-8">
        <div className="min-w-0 flex-1">
          <p title={plan.title} className="truncate text-sm font-semibold">
            {plan.title}
          </p>
          <p className="text-xs text-zinc-400">
            {formatBuyerPrice(plan.pricePaise)}
          </p>
        </div>
        <Button
          type="button"
          onClick={book}
          className="h-10 shrink-0 rounded-xl bg-white px-6 text-sm font-semibold text-zinc-900 hover:bg-zinc-100"
        >
          Book
        </Button>
      </div>
    </div>
  );
}
