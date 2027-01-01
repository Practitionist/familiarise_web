import { subMonths } from "date-fns";

/**
 * Razorpay refuses a normal refund of a payment over six months old; an instant one may still go through.
 * https://razorpay.com/docs/payments/refunds/errors/
 */
export const isPastRefundWindow = (paidAt: Date, now = new Date()): boolean =>
  paidAt < subMonths(now, 6);

/** The refund row of a transfer staff made by hand: `bank_<the bank's reference>`, unique, never an id of Razorpay's. */
export const BANK_REFUND_PREFIX = "bank_";

export const isBankRefund = (refundId: string | null | undefined): boolean =>
  refundId?.startsWith(BANK_REFUND_PREFIX) === true;
