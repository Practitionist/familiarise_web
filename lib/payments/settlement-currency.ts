/** The one currency the platform charges, refunds and pays out in; outgoing payloads carry it as `currency`. */
export const SETTLEMENT_CURRENCY = "INR";
export type SettlementCurrency = typeof SETTLEMENT_CURRENCY;

/** A response row with the settlement currency: rows store none, payloads always name it. */
export function withSettlementCurrency<T extends object>(
  row: T,
): T & { currency: SettlementCurrency } {
  return { ...row, currency: SETTLEMENT_CURRENCY };
}
