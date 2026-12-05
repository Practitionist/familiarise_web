import {
  PRIOR_PRICE_LOOKBACK_DAYS,
  STRUCK_PRICE_SHOWN_DAYS,
} from "@/lib/digital-products/constants";

const DAY_MS = 86_400_000;

export interface RecordedPrice {
  pricePaise: number;
  effectiveFrom: Date;
}

/** A struck-through earlier price and the instant (ms since epoch) it stops showing; JSON-safe for cached cards. */
export interface StruckPriceOffer {
  pricePaise: number;
  shownUntilMs: number;
}

/**
 * The earlier price a buyer sees struck through, or null. It is the lowest
 * price in effect in the 30 days before the latest reduction, shown for 30 days
 * after it, and only when the current publication spans those 30 days. `changes`
 * are the product's recorded prices, oldest first; rows from before
 * `publishedAt` belong to an earlier publication and are ignored.
 */
export function struckPricePaise({
  now,
  ...history
}: {
  publishedAt: Date | null;
  currentPricePaise: number;
  changes: readonly RecordedPrice[];
  now: Date;
}): number | null {
  return struckPriceAt(struckPriceOffer(history), now);
}

/** The offer's price while `now` is before its deadline. */
export function struckPriceAt(
  offer: StruckPriceOffer | null,
  now: Date,
): number | null {
  return offer && now.getTime() < offer.shownUntilMs ? offer.pricePaise : null;
}

/** Every clause of `struckPricePaise` except the clock, which `struckPriceAt` applies on read. */
export function struckPriceOffer({
  publishedAt,
  currentPricePaise,
  changes,
}: {
  publishedAt: Date | null;
  currentPricePaise: number;
  changes: readonly RecordedPrice[];
}): StruckPriceOffer | null {
  if (!publishedAt || currentPricePaise === 0) return null;
  const rows = changes.filter((c) => c.effectiveFrom >= publishedAt);
  if (rows.length < 2) return null;
  const reduction = rows[rows.length - 1];
  const previous = rows[rows.length - 2];
  if (
    reduction.pricePaise !== currentPricePaise ||
    reduction.pricePaise >= previous.pricePaise
  ) {
    return null;
  }
  const cutAt = reduction.effectiveFrom.getTime();
  const windowStart = cutAt - PRIOR_PRICE_LOOKBACK_DAYS * DAY_MS;
  if (publishedAt.getTime() > windowStart) return null;

  // The price in effect when the window opens, then every price set inside it.
  const opening = rows.filter((r) => r.effectiveFrom.getTime() <= windowStart);
  // No recorded row at or before the window: the history does not cover it, so nothing is shown.
  if (opening.length === 0) return null;
  const inWindow = rows.filter((r) => {
    const t = r.effectiveFrom.getTime();
    return t > windowStart && t < cutAt;
  });
  const lowest = Math.min(
    opening[opening.length - 1].pricePaise,
    ...inWindow.map((r) => r.pricePaise),
  );
  return lowest > currentPricePaise
    ? {
        pricePaise: lowest,
        shownUntilMs: cutAt + STRUCK_PRICE_SHOWN_DAYS * DAY_MS,
      }
    : null;
}
