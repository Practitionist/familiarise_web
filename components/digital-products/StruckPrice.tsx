"use client";

import { useEffect, useState } from "react";
import { PRIOR_PRICE_LOOKBACK_DAYS } from "@/lib/digital-products/constants";
import { productPriceLabel } from "@/lib/digital-products/price-label";

/** Under the product page's price, while an earlier price is struck through. */
export const EARLIER_PRICE_NOTE = `Lowest price in the ${PRIOR_PRICE_LOOKBACK_DAYS} days before this reduction.`;

/** setTimeout's longest delay; a later deadline is re-checked after this. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Whether an earlier price with this deadline (ISO) still shows. The first
 * render answers as the server did; after mount the browser's clock decides, and
 * an open tab drops it when the deadline passes.
 */
export function useEarlierPriceShown(until: string | null): boolean {
  const untilMs = until === null ? null : Date.parse(until);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (untilMs === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const left = untilMs - Date.now();
      setExpired(left <= 0);
      if (left > 0) timer = setTimeout(check, Math.min(left, MAX_TIMER_MS));
    };
    check();
    return () => clearTimeout(timer);
  }, [untilMs]);
  return untilMs !== null && !expired;
}

/** The current price, after the recorded earlier price struck through when there is one. */
export function PriceWithEarlier({
  current,
  earlier,
}: Readonly<{ current: string; earlier: string | null }>) {
  if (earlier === null) return <>{current}</>;
  return (
    <>
      <span className="sr-only">Earlier price: </span>
      <s className="mr-1.5 font-normal text-muted-foreground">{earlier}</s>
      <span className="sr-only">Current price: </span>
      {current}
    </>
  );
}

/** A product card's price; the earlier one uses the same label, so both include or exclude GST alike. */
export function ProductCardPrice({
  pricePaise,
  struckPricePaise,
  struckUntil,
  gstRegistered,
}: Readonly<{
  pricePaise: number;
  struckPricePaise: number | null;
  struckUntil: string | null;
  gstRegistered: boolean;
}>) {
  const shown = useEarlierPriceShown(struckUntil);
  return (
    <PriceWithEarlier
      current={productPriceLabel(pricePaise, gstRegistered)}
      earlier={
        shown && struckPricePaise
          ? productPriceLabel(struckPricePaise, gstRegistered)
          : null
      }
    />
  );
}
