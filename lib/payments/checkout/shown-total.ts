// The buyer's shown total against the checkout's fresh price, judged before an order is minted.

import { DiscountPriceChangedError } from "@/lib/payments/pricing/discount-price-changed-error";

/** The page keeps fractional paise and the server whole paise, so they may differ by one. */
const PREVIEW_ROUNDING_PAISE = 1;

/** True when `amountPaise` is more than the total the buyer last saw; never for a page that sent none. */
export function exceedsShownTotal(
  amountPaise: number,
  shownTotalPaise: number | undefined,
): boolean {
  return (
    shownTotalPaise !== undefined &&
    amountPaise - shownTotalPaise > PREVIEW_ROUNDING_PAISE
  );
}

export function assertShownTotalStillHolds(check: {
  /** What this checkout charges now, in paise. */
  amountPaise: number;
  currency: string;
  /** The buyer's code was turned off or expired after the page priced it. */
  discountDropped: boolean;
  /** The total the page showed next to Pay; absent from a client that predates it. */
  shownTotalPaise: number | undefined;
  /** An organisation pays, so the buyer is charged nothing at checkout. */
  orgSponsored: boolean;
}): void {
  const { amountPaise, shownTotalPaise } = check;
  if (check.discountDropped) {
    throw new DiscountPriceChangedError(
      amountPaise,
      check.currency,
      true,
      shownTotalPaise !== undefined &&
        Math.abs(amountPaise - shownTotalPaise) <= PREVIEW_ROUNDING_PAISE,
      shownTotalPaise,
    );
  }
  // Only a rise is refused: a lower charge than the page showed never costs the buyer more.
  if (!check.orgSponsored && exceedsShownTotal(amountPaise, shownTotalPaise)) {
    throw new DiscountPriceChangedError(
      amountPaise,
      check.currency,
      false,
      false,
      shownTotalPaise,
    );
  }
}
