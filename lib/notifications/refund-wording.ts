import { formatCurrencyAmount } from "@/utils/formatting";
import type { FundingRail } from "@/lib/payments/funding-rail";

/** A refund still PENDING at the gateway has started; only settlement may say it arrived. */
export function refundStartedText(
  amountPaise: number,
  currency: string,
): string {
  return `Your ${formatCurrencyAmount(amountPaise, currency)} refund has started and usually reaches you in 5–7 working days.`;
}

/** The line a cancel-time notice carries: started while pending; once settled, by where the money went. */
export function refundNoticeText(
  amountPaise: number,
  currency: string,
  pending: boolean,
  rail: FundingRail,
): string {
  if (rail === "INTERNAL") {
    return "The amount has been returned to the sponsoring organisation's balance.";
  }
  if (rail === "CREDITS") return "Your credits have been restored.";
  return pending
    ? refundStartedText(amountPaise, currency)
    : `A refund of ${formatCurrencyAmount(amountPaise, currency)} is on its way`;
}

const BACK_TO_THE_PAYER =
  "back to the card, bank account or UPI you paid with. It usually takes 5–7 working days, and we email you a receipt.";

/**
 * The money line of a cancel or removal notice, staged with the refund only owed: it says where the money goes, never
 * that it has gone. `refund` names it, for example "Your ₹500.00 refund".
 */
export function owedRefundText(rail: FundingRail, refund: string): string {
  if (rail === "CREDITS")
    return "The credits you used go back to your account.";
  if (rail === "INTERNAL") {
    return "The amount goes back to the balance of the organisation that paid.";
  }
  return `${refund} goes ${BACK_TO_THE_PAYER}`;
}

/** {@link owedRefundText} naming the amount. */
export const owedRefundAmountText = (
  rail: FundingRail,
  amountPaise: number,
  currency: string,
): string =>
  owedRefundText(
    rail,
    `Your ${formatCurrencyAmount(amountPaise, currency)} refund`,
  );

/** How a declined request's payment was funded, as the reject commit reads it; null when nothing was paid. */
export type DeclinedRequestFunding = {
  rail: FundingRail;
  /** A `free_` payment for a zero list price: no money and no credits were spent. */
  priceFree: boolean;
  /** The reject commit owes a refund, or another refund was already owed. */
  refundDue: boolean;
} | null;

/**
 * The money line of a decline notice. It is staged when only an owed refund exists, so it promises
 * a refund will happen, never that one has started, and never quotes an amount: the receipt does.
 */
export function declinedRequestMoneyText(
  funding: DeclinedRequestFunding,
): string | undefined {
  if (!funding || funding.priceFree)
    return "You were not charged for this request.";
  if (!funding.refundDue) return undefined;
  if (funding.rail === "CREDITS") {
    return "The credits you used will be returned to your account.";
  }
  if (funding.rail === "INTERNAL") {
    return "You were not charged; the amount will go back to your organisation's balance.";
  }
  return "A refund is due and will be processed. We will email you a receipt with the amount once it is confirmed.";
}
