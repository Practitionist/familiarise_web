import { PaymentGateway, RefundStatus, DisputeStatus } from "@prisma/client";

/**
 * Common payment types and interfaces for all payment gateways
 *
 * `currency` here is a `string`: these types face the gateways, which speak
 * free-form ISO codes. No row stores a currency; a vendor code is checked with
 * `toSettlementCurrency` (currency-guards.ts) before anything is written.
 */

// ============================================================================
// Payment Intent Types
// ============================================================================

export interface PaymentIntentParams {
  amount: number; // Amount in base currency (e.g., 100.00 for $100)
  currency: string;
  // Booking checkouts set appointmentId/appointmentType; standalone goods
  // (digital products) have no booking context and omit them. Kept as
  // a flat Record because Razorpay/Stripe metadata params reject
  // optional-property index signatures (`string | undefined`).
  metadata: Record<string, string>;
  paymentGateway: PaymentGateway;
  isMockPayment?: boolean; // For development: skip actual gateway calls
  // #1771 row 1 — a Razorpay Customer, so Checkout can offer to save the card.
  customerId?: string;
  // #1861 L1 — end of the slot hold this order pays for; Razorpay bounds the
  // order's capture window by it. Unset for goods without a hold.
  holdExpiresAt?: Date;
}

export interface PaymentIntent {
  id: string; // Gateway-specific payment/order ID
  client_secret: string; // Secret or URL for client-side completion
  amount: number;
  currency: string;
  status: string;
  // #1771 row 1 — echoed so the Checkout sheet can pass `customer_id`.
  customerId?: string;
}

// ============================================================================
// Refund Types
// ============================================================================

export type RefundSpeed = "normal" | "optimum";

export interface RefundParams {
  paymentIntentId: string; // Original payment ID
  /** The `pay_…` capture that confirmed the payment; without it, the order must hold exactly one capture. */
  capturedPaymentId?: string | null;
  amount?: number; // Optional partial refund amount (in base currency)
  reason?: string; // Reason for refund
  metadata?: Record<string, string>;
  // Stable per *logical* refund, not per attempt — a retry must reuse it so the
  // gateway returns the original refund instead of issuing a second one. Must
  // NOT be derived from paymentId+amount: two legitimate partial refunds of the
  // same amount would collide and the second would silently under-refund.
  //
  // #1352 — required, not optional. Optionality here was the only thing that
  // made a non-idempotent refund expressible: omit the key and a network-error
  // retry credits the customer's card twice with nothing to detect it. Every
  // real caller already passes its Phase-1 reservation id, so the type now says
  // what the code already did.
  idempotencyKey: string;
  /** Razorpay refund `receipt`: unique per gateway payment, so a second refund carrying it is refused. */
  receipt?: string;
  /** `optimum` asks for an instant refund, falling back to normal; normal when absent. */
  speed?: RefundSpeed;
  /** The currency the capture was taken in, which the gateway's answer must name; INR when absent. */
  expectedCurrency?: string;
  /** The caller reports a failed refund once per run, network faults included, so the client does not. */
  failureReportedByCaller?: boolean;
}

export interface RefundResult {
  refundId: string; // Gateway-specific refund ID
  amount: number;
  currency: string;
  status: RefundStatus;
  /** The gateway's own word, when it is a status nobody has mapped. */
  unknownStatus?: string;
  /** The bank's own reference (ARN, RRN or UTR), once it has one. */
  bankReference?: string;
  metadata?: Record<string, unknown>;
}

// ============================================================================
// Dispute Types
// ============================================================================

export interface DisputeEvidence {
  // Common evidence fields
  customerName?: string;
  customerEmailAddress?: string;
  customerPurchaseIp?: string;

  // Cancellation-related
  cancellationPolicy?: string;
  cancellationPolicyDisclosure?: string;
  cancellationRebuttal?: string;

  // Duplicate charge
  duplicateChargeId?: string;
  duplicateChargeExplanation?: string;
  duplicateChargeDocumentation?: string;

  // Product/Service description
  productDescription?: string;
  receipt?: string;

  // Customer communication
  customerCommunication?: string;

  // Uncategorized
  uncategorizedText?: string;
  uncategorizedFile?: string;
}

export interface DisputeParams {
  disputeId: string;
  evidence: DisputeEvidence;
}

export interface DisputeResult {
  disputeId: string;
  status: DisputeStatus;
  evidence?: Record<string, unknown>;
  isChargeRefundable: boolean;
  dueAt?: Date;
}

// ============================================================================
// Error Types
// ============================================================================

export class PaymentError extends Error {
  constructor(
    message: string,
    public code: string,
    public gateway?: PaymentGateway,
    public originalError?: unknown,
  ) {
    super(message);
    this.name = "PaymentError";
  }
}

/** Our own bound on a gateway call ran out; the call itself may still complete at the gateway. */
export class GatewayCallTimeoutError extends Error {
  constructor(
    readonly op: string,
    readonly timeoutMs: number,
  ) {
    super(`Razorpay SDK ${op} timed out after ${timeoutMs}ms`);
    this.name = "GatewayCallTimeoutError";
  }
}

/** A gateway call that failed because our wait ran out, bare or wrapped by the gateway's error mapper. */
export function isGatewayCallTimeout(error: unknown): boolean {
  return (
    error instanceof GatewayCallTimeoutError ||
    (error instanceof PaymentError &&
      error.originalError instanceof GatewayCallTimeoutError)
  );
}

export class RefundError extends Error {
  constructor(
    message: string,
    public code: string,
    public gateway?: PaymentGateway,
    public originalError?: unknown,
    // Razorpay's `error.reason` (e.g. input_validation_failed); the refund
    // reconciler branches on it to tell an unknown id from a transient fault.
    public reason?: string,
  ) {
    super(message);
    this.name = "RefundError";
  }
}

/** Razorpay answered 404: these keys hold no such payment or order, so no retry can refund it. */
export const GATEWAY_NOT_FOUND = "GATEWAY_NOT_FOUND";

/** The gateway will never refund this payment: it is over six months old, and its method takes no instant refund. */
export const REFUND_TOO_OLD = "REFUND_TOO_OLD";

/**
 * Refusals that prove no gateway refund was created: our own pre-call checks
 * and the gateway's 4xx validation class. Anything else (timeout, 5xx, an
 * in-flight or reused idempotency key) may have moved money.
 */
const DEFINITIVE_REFUND_REFUSAL_CODES = new Set([
  REFUND_TOO_OLD,
  "NO_PAYMENT_FOUND",
  "NOT_CAPTURED",
  "CAPTURE_AMBIGUOUS",
  "INVALID_AMOUNT",
  "RAZORPAY_NOT_INITIALIZED",
  "REFUND_IDEMPOTENCY_KEY_INVALID",
  "BAD_REQUEST_ERROR",
  GATEWAY_NOT_FOUND,
]);

/** True when the refund call failed before any gateway refund could exist. */
export function isDefinitiveRefundRefusal(error: unknown): boolean {
  if (!(error instanceof RefundError)) return false;
  if (DEFINITIVE_REFUND_REFUSAL_CODES.has(error.code)) return true;
  const original = error.originalError;
  return (
    !!original &&
    typeof original === "object" &&
    "statusCode" in original &&
    original.statusCode === 404
  );
}

export class DisputeError extends Error {
  constructor(
    message: string,
    public code: string,
    public gateway?: PaymentGateway,
    public originalError?: unknown,
  ) {
    super(message);
    this.name = "DisputeError";
  }
}
