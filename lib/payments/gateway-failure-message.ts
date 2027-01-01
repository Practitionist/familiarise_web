/**
 * What a buyer reads when Razorpay's Checkout reports `payment.failed`.
 *
 * Keyed on the error's machine-readable `reason`, then its `code`, never on the
 * wording of `description`. The reasons are Razorpay's own, from
 * https://razorpay.com/docs/errors/payments/list (read 1 January 2027).
 */
import * as Sentry from "@sentry/nextjs";

/** The error object of Checkout's `payment.failed` event, as far as it is read here. */
export interface GatewayFailure {
  code?: string;
  description?: string;
  reason?: string;
  metadata?: { payment_id?: string; order_id?: string };
}

export interface GatewayFailureMessage {
  description: string;
  /** False when neither the reason nor the code is one we word, so the reason is worth reporting. */
  known: boolean;
}

const TRY_ANOTHER = "Try again, or choose another payment method.";

const INTERNATIONAL =
  "This card can't be used here. Please use an Indian debit or credit card, UPI or net banking.";
const DECLINED = `Your bank declined this payment. ${TRY_ANOTHER} Your bank can tell you why it was declined.`;
const NO_FUNDS = `There isn't enough money in this account for the payment. ${TRY_ANOTHER}`;
const OVER_LIMIT = `This payment is over a limit on your card or account. ${TRY_ANOTHER}`;
const NOT_VERIFIED = `Your bank couldn't confirm the payment: the OTP or PIN didn't go through. ${TRY_ANOTHER}`;
const CARD_DETAILS =
  "The card details didn't match. Check the card number, expiry date and CVV, or use another card.";
const CANCELLED =
  "You cancelled the payment. You can try again when you're ready.";
const TIMED_OUT = `The payment took too long and stopped. ${TRY_ANOTHER}`;
const UPI_EXPIRED =
  "The UPI request expired before it was approved. Try again, and approve it in your UPI app.";
const UPI_ID = "That UPI ID wasn't found. Check it, or pay another way.";
const METHOD_OFF =
  "This payment method isn't available here. Please choose another one.";
const NOT_COMPLETED = `Your bank or payment app didn't complete this payment. ${TRY_ANOTHER}`;
const BANK_DOWN = `Your bank or payment app had a problem with this payment. Try again in a few minutes, or choose another payment method.`;

const BY_REASON: Readonly<Record<string, string>> = {
  international_transaction_not_allowed: INTERNATIONAL,

  card_declined: DECLINED,
  debit_declined: DECLINED,
  payment_declined: DECLINED,
  debit_instrument_blocked: DECLINED,
  debit_instrument_inactive: DECLINED,

  insufficient_funds: NO_FUNDS,

  transaction_limit_exceeded: OVER_LIMIT,
  transaction_daily_limit_exceeded: OVER_LIMIT,
  transaction_frequency_limit_exceeded: OVER_LIMIT,
  credit_limit_exceeded: OVER_LIMIT,

  authentication_failed: NOT_VERIFIED,
  incorrect_otp: NOT_VERIFIED,
  otp_expired: NOT_VERIFIED,
  otp_attempts_exceeded: NOT_VERIFIED,
  incorrect_pin: NOT_VERIFIED,
  incorrect_atm_pin: NOT_VERIFIED,
  pin_attempts_exceeded: NOT_VERIFIED,

  incorrect_card_details: CARD_DETAILS,
  incorrect_cvv: CARD_DETAILS,
  incorrect_card_expiry_date: CARD_DETAILS,
  incorrect_cardholder_name: CARD_DETAILS,
  card_number_invalid: CARD_DETAILS,
  card_expired: CARD_DETAILS,

  // Razorpay's reason when the bank or wallet gave no more specific one.
  payment_failed: NOT_COMPLETED,
  // A risk check may be Razorpay's own, and a card with no online approval is no decline.
  payment_risk_check_failed: NOT_COMPLETED,
  card_not_enrolled: NOT_COMPLETED,

  payment_cancelled: CANCELLED,

  payment_timed_out: TIMED_OUT,
  payment_session_expired: TIMED_OUT,
  request_timed_out: TIMED_OUT,

  payment_collect_request_expired: UPI_EXPIRED,

  invalid_vpa: UPI_ID,
  vpa_resolution_failed: UPI_ID,

  payment_method_not_enabled: METHOD_OFF,
  bank_not_enabled: METHOD_OFF,
  card_network_not_enabled: METHOD_OFF,
  upi_collect_not_enabled: METHOD_OFF,
  upi_intent_not_enabled: METHOD_OFF,

  bank_not_available: BANK_DOWN,
  bank_technical_error: BANK_DOWN,
  bank_cutoff_in_progress: BANK_DOWN,
  issuer_technical_error: BANK_DOWN,
  gateway_technical_error: BANK_DOWN,
  upi_app_technical_error: BANK_DOWN,
  psp_not_available: BANK_DOWN,
  psp_app_not_available: BANK_DOWN,
  payment_declined_due_to_high_traffic: BANK_DOWN,
  server_error: BANK_DOWN,
};

// Razorpay's error codes are coarse: only the two that say the fault was not the buyer's are worded.
const BY_CODE: Readonly<Record<string, string>> = {
  GATEWAY_ERROR: BANK_DOWN,
  SERVER_ERROR: BANK_DOWN,
};

/** The sentence for a failed payment, and whether it came from a reason or code we word. */
export function gatewayFailureMessage(
  error: GatewayFailure | null | undefined,
): GatewayFailureMessage {
  const byReason = error?.reason ? BY_REASON[error.reason] : undefined;
  if (byReason) return { description: byReason, known: true };
  const byCode = error?.code ? BY_CODE[error.code] : undefined;
  if (byCode) return { description: byCode, known: true };
  const paymentId = error?.metadata?.payment_id;
  return {
    description: paymentId
      ? `${TRY_ANOTHER} If it keeps failing, contact support and quote ${paymentId}.`
      : `${TRY_ANOTHER} If it keeps failing, contact support.`,
    known: false,
  };
}

/**
 * Reports one failure whose reason is not worded above, grouped by reason, so the map can grow, also when its code
 * is worded. An expected decline is never reported: a `payment.failed` webhook already stores its full payload.
 * True when it reported.
 */
export function reportUnmappedGatewayFailure(
  error: GatewayFailure | null | undefined,
  surface: string,
): boolean {
  const worded = error?.reason
    ? error.reason in BY_REASON
    : gatewayFailureMessage(error).known;
  if (worded) return false;
  Sentry.captureMessage("Razorpay payment.failed with an unmapped reason", {
    level: "warning",
    tags: { subsystem: "payments", surface, gatewayCode: error?.code },
    fingerprint: [
      "razorpay-unmapped-failure",
      error?.reason ?? error?.code ?? "none",
    ],
    extra: {
      reason: error?.reason,
      code: error?.code,
      paymentId: error?.metadata?.payment_id,
    },
  });
  return true;
}
