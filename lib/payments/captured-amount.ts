import {
  formatCurrencyAmount,
  formatCurrencyAmountBare,
} from "@/utils/formatting";

/** Every booking order is minted in INR, so only an INR capture can pay for one. */
export const BOOKING_CAPTURE_CURRENCY = "INR";

/** An amount in its own currency, e.g. "₹500.00" or "USD 6.00"; a code no formatter accepts reads as minor units. */
export function capturedAmountText(amount: number, currency: string): string {
  if (currency === BOOKING_CAPTURE_CURRENCY) {
    return formatCurrencyAmount(amount, currency);
  }
  try {
    return `${currency.toUpperCase()} ${formatCurrencyAmountBare(amount, currency)}`;
  } catch {
    return `${amount} minor units of ${JSON.stringify(currency)}`;
  }
}
