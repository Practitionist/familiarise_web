/**
 * A discount code that no longer gives the total its order was priced at; registered as a
 * 409 business refusal. The body tells the buyer what the order costs now.
 */
export class DiscountPriceChangedError extends Error {
  readonly code = "DISCOUNT_PRICE_CHANGED" as const;
  readonly httpStatus = 409;

  constructor(
    /** What the order costs now, in paise: with the code's current terms, or with no code. */
    readonly newTotalPaise: number,
    readonly currency: string,
    /** True when the code can no longer be used at all, so the new total carries no code. */
    readonly discountRemoved: boolean,
    /** True when the buyer still pays the priced total: only what the discount and credits each cover moved. */
    readonly totalUnchanged: boolean,
    /** The total the buyer last saw, in paise; absent when no page named one. */
    readonly previousTotalPaise?: number,
  ) {
    super(
      `Discount code no longer gives the priced total: the order now costs ${newTotalPaise} paise ${
        discountRemoved ? "without the code" : "on the code's current terms"
      }.`,
    );
    this.name = "DiscountPriceChangedError";
  }
}
