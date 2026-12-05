import {
  PRIOR_PRICE_LOOKBACK_DAYS,
  STRUCK_PRICE_SHOWN_DAYS,
} from "@/lib/digital-products/constants";

const DAY_MS = 86_400_000;

export interface RecordedPrice {
  pricePaise: number;
  effectiveFrom: Date;
}

/**
 * The earlier price a buyer sees struck through, or null. It is the lowest
 * price in effect in the 30 days before the latest reduction, shown for 30 days
 * after it, and only when the current publication spans those 30 days. `changes`
 * are the product's recorded prices, oldest first; rows from before
 * `publishedAt` belong to an earlier publication and are ignored.
 */
export function struckPricePaise({
  publishedAt,
  currentPricePaise,
  changes,
  now,
}: {
  publishedAt: Date | null;
  currentPricePaise: number;
  changes: readonly RecordedPrice[];
  now: Date;
}): number | null {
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
  if (now.getTime() >= cutAt + STRUCK_PRICE_SHOWN_DAYS * DAY_MS) return null;

  // The price in effect when the window opens, then every price set inside it.
  const opening = rows.filter((r) => r.effectiveFrom.getTime() <= windowStart);
  // No row at or before the window: the history was cut short, so nothing is shown.
  if (opening.length === 0) return null;
  const inWindow = rows.filter((r) => {
    const t = r.effectiveFrom.getTime();
    return t > windowStart && t < cutAt;
  });
  const lowest = Math.min(
    opening[opening.length - 1].pricePaise,
    ...inWindow.map((r) => r.pricePaise),
  );
  return lowest > currentPricePaise ? lowest : null;
}
