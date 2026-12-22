/** Which rail a booking's money travels on, in or out. */
export type FundingRail = "GATEWAY" | "INTERNAL" | "CREDITS";

/** Where a rail's refund goes: a bank or card, the paying organisation, or the buyer's credits. */
export type RefundReturnedTo = "BANK" | "ORGANISATION" | "CREDITS";

export const REFUND_RETURNED_TO: Record<FundingRail, RefundReturnedTo> = {
  GATEWAY: "BANK",
  INTERNAL: "ORGANISATION",
  CREDITS: "CREDITS",
};

/** Org-funded bookings carry a synthetic paymentIntent no gateway can refund. */
export function isInternalFundedIntent(paymentIntent: string): boolean {
  return paymentIntent.startsWith("org_");
}

/** Fully credit-funded bookings — zero gateway money, credits to restore. */
export function isFreeCreditIntent(paymentIntent: string): boolean {
  return paymentIntent.startsWith("free_");
}

/** A `free_` payment for a zero list price: nothing paid and no credit spent, so a cancel writes no refund. */
export function isPriceFreePayment(p: {
  paymentIntent: string;
  amountPaise: number;
  listPricePaise: number;
}): boolean {
  return (
    isFreeCreditIntent(p.paymentIntent) &&
    p.amountPaise === 0 &&
    p.listPricePaise === 0
  );
}

/**
 * The rail a payment refunds on, decided before anything moves, so the
 * cancellation quote and the refund itself can never name different rails.
 */
export function fundingRailForIntent(
  paymentIntent: string | null | undefined,
): FundingRail {
  if (!paymentIntent) return "GATEWAY";
  if (isFreeCreditIntent(paymentIntent)) return "CREDITS";
  if (isInternalFundedIntent(paymentIntent)) return "INTERNAL";
  return "GATEWAY";
}
