/**
 * Discount applied to a checkout session.
 * Shared across all 4 checkout pages (consultation, subscription, webinar, class).
 */
export interface AppliedDiscount {
  code: string;
  discountType: "PERCENTAGE" | "FIXED_AMOUNT";
  /** PERCENTAGE: basis points (2100 = 21%); null otherwise. */
  percentBps: number | null;
  /** FIXED_AMOUNT: paise off; null otherwise. */
  amountPaise: number | null;
  discountAmount?: number;
}
