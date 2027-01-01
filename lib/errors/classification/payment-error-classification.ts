/**
 * Centralized error classification for payment-related API routes.
 *
 * Separates *business-logic rejections* (expected, clean one-liner log)
 * from *infrastructure failures* (unexpected, full stack trace for debugging).
 *
 * Usage:
 *   import { classifyError, logClassifiedError } from "@/lib/errors/classification/payment-error-classification";
 *
 *   const classified = classifyError(error);
 *   logClassifiedError("Checkout", classified, error);
 */

// ============================================================================
// Error Types — used by both server routes and frontend toast mapping
// ============================================================================

export const ErrorTypes = {
  // Business-logic rejections (expected — user can fix or retry differently)
  EVENT_EXPIRED: "EVENT_EXPIRED_ERROR",
  AVAILABILITY: "AVAILABILITY_ERROR",
  // #1757 — a webinar or class at capacity. Coded so the checkout catches
  // report it expected; the "full" prose pattern below still classifies old callers.
  EVENT_FULL: "EVENT_FULL_ERROR",
  DUPLICATE_REGISTRATION: "DUPLICATE_REGISTRATION_ERROR",
  NOT_FOUND: "NOT_FOUND_ERROR",
  REFUND_BLOCKED: "REFUND_BLOCKED_ERROR",
  LOCK_CONTENTION: "LOCK_CONTENTION_ERROR",
  UNSUPPORTED_CONFIG: "UNSUPPORTED_CONFIG_ERROR",
  GATEWAY_UNAVAILABLE: "GATEWAY_UNAVAILABLE_ERROR",
  // #1426 — CONSENT_REQUIRED/CONSENT_WITHDRAWN flow through classifyByErrorCode
  // below, so their value only has to be unique. WALLET_FROZEN never reaches
  // classifyByErrorCode (app/api/checkout/route.ts intercepts WalletFrozenError
  // by instanceof and hardcodes `errorType: "WALLET_FROZEN"` in the response
  // JSON), so this value must equal that literal or the toast map misses it.
  WALLET_FROZEN: "WALLET_FROZEN",
  // #1580 — the plan's owner or an accepted collaborator buying their own seat.
  SELF_BOOKING: "SELF_BOOKING_ERROR",
  CONSENT_REQUIRED: "CONSENT_REQUIRED_ERROR",
  CONSENT_WITHDRAWN: "CONSENT_WITHDRAWN_ERROR",
  // Same literal-equality rule as WALLET_FROZEN above: the checkout route
  // intercepts DomainVerificationRequiredError by instanceof and hardcodes this
  // string in the response JSON.
  DOMAIN_VERIFICATION_REQUIRED: "DOMAIN_VERIFICATION_REQUIRED",
  // #1458 — the three org-programme refusals checkout can raise from inside its
  // transaction. Each is a rejection the buyer or their admin can act on, so
  // each carries its own toast rather than sharing one "config" bucket.
  PROGRAM_CAP_EXHAUSTED: "PROGRAM_CAP_EXHAUSTED_ERROR",
  PROGRAM_SESSION_CAP_REACHED: "PROGRAM_SESSION_CAP_REACHED_ERROR",
  OVERAGE_CHARGE_MEMBER_UNSUPPORTED: "OVERAGE_CHARGE_MEMBER_UNSUPPORTED_ERROR",
  // #1467 — the two org-sponsorship refusals raised BEFORE checkout takes its
  // lock. They are entitlement states, not overage states, so they get their own
  // types rather than borrowing one of the three above.
  PROGRAM_ASSIGNMENT_INACTIVE: "PROGRAM_ASSIGNMENT_INACTIVE_ERROR",
  // The member's cover starts later; the sentence names the day.
  PROGRAM_COVER_NOT_STARTED: "PROGRAM_COVER_NOT_STARTED_ERROR",
  BILLING_SUSPENDED_DUNNING: "BILLING_SUSPENDED_DUNNING_ERROR",
  // #1477 — an overdrawn org wallet. Distinct from WALLET_FROZEN above: the
  // balance is trustworthy and simply too small, so the fix is a top-up rather
  // than an ops reconciliation. The checkout route reaches this through
  // `ErrorTypes`, so the value is free to keep the `_ERROR` suffix.
  WALLET_INSUFFICIENT_FUNDS: "WALLET_INSUFFICIENT_FUNDS_ERROR",
  // #1582 B-P1-01b/c, #1564, #1586 J32 — the org-sponsorship, panel, currency
  // and credit refusals checkout still threw as bare Errors (500 UNKNOWN).
  ORG_NOT_OPERATIONAL: "ORG_NOT_OPERATIONAL_ERROR",
  ORG_CANNOT_SPONSOR: "ORG_CANNOT_SPONSOR_ERROR",
  ORG_MEMBERSHIP_REQUIRED: "ORG_MEMBERSHIP_REQUIRED_ERROR",
  // Org money funds LEARNER memberships only.
  SPONSOR_SEAT_ROLE: "SPONSOR_SEAT_ROLE_ERROR",
  ORG_CREDIT_LIMIT_REACHED: "ORG_CREDIT_LIMIT_REACHED_ERROR",
  EXPERT_NOT_ON_PANEL: "EXPERT_NOT_ON_PANEL_ERROR",
  EXPERT_EXCLUSIVE_ENGAGEMENT: "EXPERT_EXCLUSIVE_ENGAGEMENT_ERROR",
  // #1766 — the buyer already holds this plan with entitlement left.
  MENTORSHIP_ALREADY_ACTIVE: "MENTORSHIP_ALREADY_ACTIVE_ERROR",
  // The buyer has not accepted how many of the plan's sessions have no open time.
  ROOM_UNCONFIRMED: "ROOM_UNCONFIRMED_ERROR",
  // The plan's first week has no free time, so it starts later than the page said.
  PLAN_START_MOVED: "PLAN_START_MOVED_ERROR",
  // No start of the plan in reach has any free time, so it is not sold.
  EXPERT_NO_FREE_TIME: "EXPERT_NO_FREE_TIME_ERROR",
  // The expert edited the plan after this order froze its terms.
  PLAN_TERMS_CHANGED: "PLAN_TERMS_CHANGED_ERROR",
  // The expert's limit on live plan clients is reached.
  PLAN_CLIENTS_FULL: "PLAN_CLIENTS_FULL_ERROR",
  // A direct 1:1 checkout for an expert who reviews requests first.
  REQUEST_APPROVAL_REQUIRED: "REQUEST_APPROVAL_REQUIRED_ERROR",
  CURRENCY_UNSUPPORTED: "CURRENCY_UNSUPPORTED_ERROR",
  CREDIT_SHORTFALL: "CREDIT_SHORTFALL_ERROR",
  DISCOUNT_CURRENCY_MISMATCH: "DISCOUNT_CURRENCY_MISMATCH_ERROR",
  DISCOUNT_EXHAUSTED: "DISCOUNT_EXHAUSTED_ERROR",
  // A code that is unknown, switched off or expired when checkout re-validates it.
  DISCOUNT_CODE_INVALID: "DISCOUNT_CODE_INVALID_ERROR",
  // Literal-equality rule as WALLET_FROZEN: the checkout modal hands this
  // string straight to the toast map as `code` when verify answers non-2xx.
  VERIFICATION_FAILED: "VERIFICATION_FAILED",
  // #1775 / #1780 — the booking-money refusals (lib/booking/booking-rule-error.ts).
  BOOKING_RULE: "BOOKING_RULE_ERROR",

  // Infrastructure failures (unexpected — ops/dev needs to investigate)
  PAYMENT_CONFIG: "PAYMENT_CONFIG_ERROR",
  PAYMENT_PROCESSING: "PAYMENT_PROCESSING_ERROR",
  DATABASE: "DATABASE_ERROR",
  // Contended checkout locks answer 409 with these literal codes (the route
  // forwards error.code, not an ErrorTypes value). Registered so the second
  // attempt — or a busy answer without retryAfter — gets a "still busy,
  // card not charged" toast instead of UNKNOWN.
  EVENT_CHECKOUT_BUSY: "EVENT_CHECKOUT_BUSY",
  LEARNER_BOOKING_BUSY: "LEARNER_BOOKING_BUSY",
  // Same literal-equality rule as the two above, and the same reason it is not
  // a fall-through: these are `error.code` off a typed Error class
  // (utils/appointmentlock.ts) that the route forwards verbatim, so the value
  // here must BE that string or the toast map misses it and the buyer is told
  // "Something Went Wrong" about an outcome the server already described.
  //   SERIALIZATION_CONFLICT          — P2034 retries exhausted, 409 + retryAfter
  //   EVENT_SOLD_OUT                  — EventFullError, 409, terminal
  //   EVENT_CHECKOUT_LOCK_UNAVAILABLE — Redis unreachable, fail-closed 503
  //   BOOKING_LOCK_UNAVAILABLE        — same, for every non-flash-sale atom
  //
  // SERIALIZATION_CONFLICT and the two BUSY codes are the three the client
  // auto-retries exactly once (app/checkout/plans/utils.ts `BUSY_ERROR_TYPES`),
  // so this map is what the SECOND failure reads — the one the buyer actually
  // sees, because the first one already toasted "someone is one step ahead".
  SERIALIZATION_CONFLICT: "SERIALIZATION_CONFLICT",
  // An expired transaction or a driver read timeout before the booking commits; 503 + retryAfter.
  DATABASE_BUSY: "DATABASE_BUSY",
  EVENT_SOLD_OUT: "EVENT_SOLD_OUT",
  EVENT_CHECKOUT_LOCK_UNAVAILABLE: "EVENT_CHECKOUT_LOCK_UNAVAILABLE",
  BOOKING_LOCK_UNAVAILABLE: "BOOKING_LOCK_UNAVAILABLE",
  // The two client-picked-start refusals (lib/payments/utils/slot-validation.ts,
  // raised at the Zod edge in schemas/checkout.ts and schemas/slots.ts). They
  // travel as `code` ALONGSIDE `errorType: "AVAILABILITY_ERROR"`, so
  // `AVAILABILITY_ERROR` alone titles a lead-time refusal "No Longer Available" —
  // a fact about the listing, not about the buyer who dawdled on the pay page.
  // The client passes `code` to `getErrorToast` ahead of `errorType` for
  // exactly this reason.
  SLOT_TOO_SOON: "SLOT_TOO_SOON",
  SLOT_NOT_ON_GRID: "SLOT_NOT_ON_GRID",
  SLOT_TOO_FAR: "SLOT_TOO_FAR",
  // Another buyer took this 1:1 time first; rides as `code` beside AVAILABILITY_ERROR.
  SLOT_TAKEN: "SLOT_TAKEN",
  // A seat checkout whose hold ended before its gateway order was filled in.
  SEAT_HOLD_LAPSED: "SEAT_HOLD_LAPSED",
  // A replay of a seat checkout whose order is still being minted; 409 + retryAfter.
  CHECKOUT_IN_PROGRESS: "CHECKOUT_IN_PROGRESS",
  // A same-key replay of a paid checkout that ended without a live booking; 409, terminal.
  CHECKOUT_REFUNDED: "CHECKOUT_REFUNDED",
  CHECKOUT_REFUND_IN_PROGRESS: "CHECKOUT_REFUND_IN_PROGRESS",
  CHECKOUT_NEEDS_SUPPORT: "CHECKOUT_NEEDS_SUPPORT",
  CHECKOUT_BOOKING_ENDED: "CHECKOUT_BOOKING_ENDED",
  // A same-key replay of an open checkout whose gateway deadline has passed; 409, the attempt is over.
  CHECKOUT_HOLD_EXPIRED: "CHECKOUT_HOLD_EXPIRED",
  // A platform code on an order whose take cannot fund promo (fee waiver, host org).
  DISCOUNT_NOT_APPLICABLE: "DISCOUNT_NOT_APPLICABLE_ERROR",
  // A code that no longer gives the total its order was priced at; the body carries the new total.
  DISCOUNT_PRICE_CHANGED: "DISCOUNT_PRICE_CHANGED_ERROR",
  // Organisation-funded rails while the platform is not GST-registered.
  GST_REGISTRATION_REQUIRED: "GST_REGISTRATION_REQUIRED_ERROR",
  // PLATFORM_GSTIN set but unusable: pricing refuses instead of charging 0% GST.
  GST_CONFIG_INVALID: "GST_CONFIG_INVALID_ERROR",

  // Catch-all
  UNKNOWN: "UNKNOWN_ERROR",
} as const;

export type ErrorType = (typeof ErrorTypes)[keyof typeof ErrorTypes];

/**
 * Refusals that mean the chosen 1:1 time can never be bought as picked, so the
 * buyer is sent back to the plan's grid. Lock contention, busy retries and
 * payment failures are not here: the same time may still succeed.
 */
const TERMINAL_SLOT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ErrorTypes.SLOT_TAKEN,
  ErrorTypes.SLOT_TOO_SOON,
  ErrorTypes.SLOT_NOT_ON_GRID,
  ErrorTypes.SLOT_TOO_FAR,
]);

export function isTerminalSlotRefusal(code: string | undefined): boolean {
  return code !== undefined && TERMINAL_SLOT_REFUSAL_CODES.has(code);
}

// ============================================================================
// Business-logic error patterns
// ============================================================================

/**
 * Each entry maps a keyword (matched case-insensitively against error.message)
 * to an ErrorType. Order matters — first match wins.
 */
export const BUSINESS_ERROR_PATTERNS: ReadonlyArray<{
  pattern: string;
  errorType: ErrorType;
}> = [
  // Event lifecycle
  { pattern: "already ended", errorType: ErrorTypes.EVENT_EXPIRED },
  { pattern: "has been cancelled", errorType: ErrorTypes.EVENT_EXPIRED },
  { pattern: "no longer accept", errorType: ErrorTypes.EVENT_EXPIRED },

  // Scheduling / availability
  { pattern: "has not been scheduled", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "currently booking", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "currently checking out", errorType: ErrorTypes.AVAILABILITY },
  // Learner double-book (FAMILIARISE_WEB-P) — message has no "slot" substring.
  {
    pattern: "already have a session booked",
    errorType: ErrorTypes.AVAILABILITY,
  },
  { pattern: "slot", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "availability", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "capacity", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "full", errorType: ErrorTypes.AVAILABILITY },

  // Duplicate registrations
  {
    pattern: "already registered",
    errorType: ErrorTypes.DUPLICATE_REGISTRATION,
  },
  { pattern: "already enrolled", errorType: ErrorTypes.DUPLICATE_REGISTRATION },

  // Not found
  { pattern: "not found", errorType: ErrorTypes.NOT_FOUND },

  // Refund guards
  {
    pattern: "already been paid out",
    errorType: ErrorTypes.REFUND_BLOCKED,
  },
  {
    pattern: "already been fully refunded",
    errorType: ErrorTypes.REFUND_BLOCKED,
  },
  {
    pattern: "exceeds available balance",
    errorType: ErrorTypes.REFUND_BLOCKED,
  },
  {
    pattern: "only successful payments",
    errorType: ErrorTypes.REFUND_BLOCKED,
  },

  // Discount / pricing validation
  { pattern: "discount code", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "maximum uses", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "minimum order", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "below the", errorType: ErrorTypes.AVAILABILITY },
  { pattern: "percentage value must be", errorType: ErrorTypes.AVAILABILITY },

  // Org credit pool
  { pattern: "insufficient credits", errorType: ErrorTypes.AVAILABILITY },

  // Lock contention (payout batches, etc.)
  { pattern: "already in progress", errorType: ErrorTypes.LOCK_CONTENTION },

  // Config the schema understands but the runtime doesn't (e.g. PROJECT
  // funding source reserved for v2 — checkout must reject rather than
  // silently fall back to TAG_ONLY).
  {
    pattern: "funding source is not yet supported",
    errorType: ErrorTypes.UNSUPPORTED_CONFIG,
  },
] as const;

// ============================================================================
// Infrastructure error patterns
// ============================================================================

export const INFRA_ERROR_PATTERNS: ReadonlyArray<{
  patterns: string[];
  errorType: ErrorType;
  userMessage: string;
}> = [
  {
    patterns: ["Authentication failed", "Invalid API key"],
    errorType: ErrorTypes.PAYMENT_CONFIG,
    userMessage:
      "Payments aren't working right now. Please try again shortly. If this keeps happening, contact support.",
  },
  // The #1219 posture guard: a Razorpay TEST key under NODE_ENV=production.
  // Reaches the route as a typed PaymentError now that the gateway loads at
  // call time; it is a configuration fault, never "try again later".
  {
    patterns: ["RAZORPAY_TEST_KEY_IN_PRODUCTION", "Razorpay TEST key"],
    errorType: ErrorTypes.PAYMENT_CONFIG,
    userMessage:
      "Payments are not available right now. Please contact support.",
  },
  {
    patterns: ["Prisma", "database"],
    errorType: ErrorTypes.DATABASE,
    userMessage: "We couldn't save that just now. Please try again shortly.",
  },
  {
    patterns: ["Failed to create payment intent"],
    errorType: ErrorTypes.PAYMENT_PROCESSING,
    userMessage: "Payments aren't working right now. Please try again shortly.",
  },
] as const;

// ============================================================================
// Typed error codes
// ============================================================================

/**
 * Errors that carry a machine-readable `code` are classified on that code
 * rather than on their prose, so rewording a message can never re-route it.
 *
 * A gateway that exists in the enum with nothing behind it is the caller
 * asking for a payment method we do not offer. That is a rejection the buyer can act on by choosing another
 * method, not the 500 the message-only classifier fell through to.
 */
interface BusinessErrorEntry {
  code: string;
  errorType: ErrorType;
  httpStatus: number;
  /** Replaces the thrown message when that message names ids or internals. */
  userMessage?: string;
}

/** A webinar or class seat runs at its event's time, so checkout never takes one. */
export const EVENT_SEAT_TIMES_SENT_MESSAGE =
  "This seat runs at the event's own time. Refresh the page and try again.";

const BUSINESS_ERROR_ENTRIES = [
  {
    code: "UNSUPPORTED_GATEWAY",
    errorType: ErrorTypes.GATEWAY_UNAVAILABLE,
    httpStatus: 422,
  },
  // #1426 — the wallet-freeze and consent guards throw with these codes
  // (lib/payments/checkout: org-funding.ts, occupancy-validate.ts,
  // commit/org-utilization.ts) but had no
  // BUSINESS_ERROR_CODES row, so classifyError's message-only fallback
  // mislabelled them 500 instead of the buyer-actionable rejection they are.
  {
    code: "WALLET_FROZEN",
    errorType: ErrorTypes.WALLET_FROZEN,
    httpStatus: 409,
  },
  // #1757 — "Webinar is full" / "Class is full" were bare Errors: the prose
  // classifier answered 409-ish AVAILABILITY to the buyer, but checkout's outer
  // catch only recognises registered codes and paged every one as a fault
  // (FAMILIARISE_WEB-2J).
  {
    code: "EVENT_FULL",
    errorType: ErrorTypes.EVENT_FULL,
    httpStatus: 409,
  },
  {
    code: "SELF_BOOKING",
    errorType: ErrorTypes.SELF_BOOKING,
    httpStatus: 409,
  },
  {
    code: "CONSENT_REQUIRED",
    errorType: ErrorTypes.CONSENT_REQUIRED,
    httpStatus: 403,
  },
  {
    code: "CONSENT_WITHDRAWN",
    errorType: ErrorTypes.CONSENT_WITHDRAWN,
    httpStatus: 403,
  },
  // #1407 — invoice funding is gated on a verified domain
  // (lib/enterprise/governance.ts). The guard throws its own 403, but with no
  // row here the message-only fallback answered 500 UNKNOWN_ERROR and the buyer
  // saw "something went wrong" for a condition their admin can actually fix.
  {
    code: "DOMAIN_VERIFICATION_REQUIRED",
    errorType: ErrorTypes.DOMAIN_VERIFICATION_REQUIRED,
    httpStatus: 403,
  },
  // #1458 — all four are thrown from inside the checkout transaction, where the
  // catch used to rewrite anything it did not recognise to "Failed to record
  // payment information". With a row here the code survives the rethrow and the
  // buyer gets the status and the copy that match the actual refusal.
  {
    code: "PROGRAM_CAP_EXHAUSTED",
    errorType: ErrorTypes.PROGRAM_CAP_EXHAUSTED,
    httpStatus: 402,
  },
  {
    code: "PROGRAM_SESSION_CAP_REACHED",
    errorType: ErrorTypes.PROGRAM_SESSION_CAP_REACHED,
    httpStatus: 402,
  },
  {
    code: "OVERAGE_CHARGE_MEMBER_UNSUPPORTED",
    errorType: ErrorTypes.OVERAGE_CHARGE_MEMBER_UNSUPPORTED,
    httpStatus: 409,
  },
  {
    code: "OVERAGE_UNSUPPORTED_FUNDING",
    errorType: ErrorTypes.UNSUPPORTED_CONFIG,
    httpStatus: 409,
  },
  // #1467 — both were bare `new Error(...)` and so fell through the
  // message-only fallback to 500 UNKNOWN_ERROR. A member whose organisation's
  // contract had merely lapsed could not tell the refusal from a crash, and
  // every one of them opened a Sentry incident.
  {
    code: "PROGRAM_ASSIGNMENT_INACTIVE",
    errorType: ErrorTypes.PROGRAM_ASSIGNMENT_INACTIVE,
    httpStatus: 409,
  },
  // No userMessage: the thrown sentence names the day.
  {
    code: "PROGRAM_COVER_NOT_STARTED",
    errorType: ErrorTypes.PROGRAM_COVER_NOT_STARTED,
    httpStatus: 409,
  },
  {
    code: "BILLING_SUSPENDED_DUNNING",
    errorType: ErrorTypes.BILLING_SUSPENDED_DUNNING,
    httpStatus: 402,
  },
  // #1477 — `walletDebit`'s overdraft guard throws from inside the checkout
  // transaction, and its message ("Insufficient wallet balance on billing
  // account …") matches nothing in the prose fallback, so every low-wallet
  // booking answered 500 and paged as an unexpected fault. 402 is the same
  // "this account cannot fund it" status the programme-budget refusals use.
  {
    code: "WALLET_INSUFFICIENT_FUNDS",
    errorType: ErrorTypes.WALLET_INSUFFICIENT_FUNDS,
    httpStatus: 402,
  },
  // FAMILIARISE_WEB-3J — `RefundError("NO_PAYMENT_FOUND")` is the gateway
  // saying the order was never paid: a refusal the operator can act on, not a
  // fault, so it must never fall through to 500 UNKNOWN_ERROR.
  {
    code: "NO_PAYMENT_FOUND",
    errorType: ErrorTypes.REFUND_BLOCKED,
    httpStatus: 409,
    userMessage:
      "We couldn't process the refund automatically; support has been notified.",
  },
  // #1598 P4-P0-05 — erasure refused while payouts, earnings, invoices or
  // disputes are still moving for the user; the route answers the code with
  // the counts, registered for parity.
  {
    code: "ERASURE_BLOCKED_MONEY_IN_FLIGHT",
    errorType: ErrorTypes.REFUND_BLOCKED,
    httpStatus: 409,
    userMessage:
      "We can't delete this account yet because some payments or payouts are still being settled. Please try again once they finish.",
  },
  // #1584 P1-GW01c — an org payout batch asked for a gateway that cannot
  // disburse it; the route answers the code directly, registered for parity.
  {
    code: "GATEWAY_UNSUPPORTED_FOR_PAYOUT",
    errorType: ErrorTypes.GATEWAY_UNAVAILABLE,
    httpStatus: 400,
    userMessage:
      "Organisation payouts disburse through RazorpayX only; choose RAZORPAY.",
  },
  // #1582 B-P1-01b/c — org-sponsorship refusals thrown inside and before the
  // checkout transaction. Each names the admin who can act; none is a fault.
  {
    code: "ORG_NOT_OPERATIONAL",
    errorType: ErrorTypes.ORG_NOT_OPERATIONAL,
    httpStatus: 403,
    userMessage:
      "Your organisation cannot sponsor bookings right now. Ask your organisation admin, or book this session yourself.",
  },
  {
    code: "ORG_CANNOT_SPONSOR",
    errorType: ErrorTypes.ORG_CANNOT_SPONSOR,
    httpStatus: 403,
    userMessage:
      "Your organisation is not set up to sponsor bookings. Ask your billing admin to enable sponsorship, or book this session yourself.",
  },
  {
    code: "ORG_MEMBERSHIP_REQUIRED",
    errorType: ErrorTypes.ORG_MEMBERSHIP_REQUIRED,
    httpStatus: 403,
    userMessage:
      "You are not an active member of this organisation, so it cannot sponsor this booking.",
  },
  {
    code: "SPONSOR_SEAT_ROLE",
    errorType: ErrorTypes.SPONSOR_SEAT_ROLE,
    httpStatus: 409,
    userMessage:
      "Sponsored seats are for learners in your organisation. Book this session yourself instead.",
  },
  // #1744 row 4 — no userMessage: the thrown sentence names the rupee limit
  // and the outstanding figure (assertWithinInvoiceCreditLimit).
  {
    code: "ORG_CREDIT_LIMIT_REACHED",
    errorType: ErrorTypes.ORG_CREDIT_LIMIT_REACHED,
    httpStatus: 402,
  },
  {
    code: "EXPERT_NOT_ON_PANEL",
    errorType: ErrorTypes.EXPERT_NOT_ON_PANEL,
    httpStatus: 409,
    userMessage:
      "This expert is not on your organisation's approved panel for this programme. Choose a listed expert or ask your organisation admin.",
  },
  {
    code: "EXPERT_EXCLUSIVE_ENGAGEMENT",
    errorType: ErrorTypes.EXPERT_EXCLUSIVE_ENGAGEMENT,
    httpStatus: 409,
    userMessage:
      "This expert works exclusively through their organisation; their independent plans cannot be booked.",
  },
  // #1766 — no userMessage: the thrown sentence names the sessions left.
  {
    code: "MENTORSHIP_ALREADY_ACTIVE",
    errorType: ErrorTypes.MENTORSHIP_ALREADY_ACTIVE,
    httpStatus: 409,
  },
  // No userMessage: the thrown sentence says what to do instead.
  {
    code: "ROOM_UNCONFIRMED",
    errorType: ErrorTypes.ROOM_UNCONFIRMED,
    httpStatus: 409,
  },
  {
    code: "PLAN_START_MOVED",
    errorType: ErrorTypes.PLAN_START_MOVED,
    httpStatus: 409,
  },
  {
    code: "EXPERT_NO_FREE_TIME",
    errorType: ErrorTypes.EXPERT_NO_FREE_TIME,
    httpStatus: 409,
  },
  {
    code: "PLAN_TERMS_CHANGED",
    errorType: ErrorTypes.PLAN_TERMS_CHANGED,
    httpStatus: 409,
  },
  {
    code: "PLAN_CLIENTS_FULL",
    errorType: ErrorTypes.PLAN_CLIENTS_FULL,
    httpStatus: 409,
  },
  {
    code: "REQUEST_APPROVAL_REQUIRED",
    errorType: ErrorTypes.REQUEST_APPROVAL_REQUIRED,
    httpStatus: 409,
  },
  // #1564 — a non-INR plan price or settlement is a configuration the platform
  // does not offer, not a crash; 422 like the other unsupported-config codes.
  {
    code: "CURRENCY_UNSUPPORTED",
    errorType: ErrorTypes.CURRENCY_UNSUPPORTED,
    httpStatus: 422,
    userMessage:
      "This plan is priced in a currency we cannot charge yet. Your card was not charged.",
  },
  {
    code: "NON_INR_SETTLEMENT",
    errorType: ErrorTypes.CURRENCY_UNSUPPORTED,
    httpStatus: 422,
    userMessage:
      "Payments settle in Indian rupees only, so this amount cannot be charged. Your card was not charged.",
  },
  // #1586 J32 — a concurrent checkout consumed the credits this order was
  // priced with; the tx aborts and a retry re-prices. Carries retryAfter.
  {
    code: "CREDIT_SHORTFALL",
    errorType: ErrorTypes.CREDIT_SHORTFALL,
    httpStatus: 409,
    userMessage:
      "Your available credits changed while this booking was being priced. Please try again — your card was not charged.",
  },
  // One live welcome-discounted order per buyer; resuming that same order is still allowed.
  {
    code: "WELCOME_DISCOUNT_IN_USE",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 409,
    userMessage:
      "Your welcome discount is already on another open booking. Finish or cancel that booking first — your card was not charged.",
  },
  // Its old message matched the "discount code" prose pattern and answered
  // AVAILABILITY with "No Longer Available", which is the wrong story.
  {
    code: "DISCOUNT_CURRENCY_MISMATCH",
    errorType: ErrorTypes.DISCOUNT_CURRENCY_MISMATCH,
    httpStatus: 400,
    userMessage:
      "This discount code is for a different currency and cannot be applied to this plan.",
  },
  {
    code: "DISCOUNT_CODE_INVALID",
    errorType: ErrorTypes.DISCOUNT_CODE_INVALID,
    httpStatus: 400,
    userMessage:
      "That discount code is not valid for this purchase. Remove it and try again — your card was not charged.",
  },
  {
    code: "DISCOUNT_EXHAUSTED",
    errorType: ErrorTypes.DISCOUNT_EXHAUSTED,
    httpStatus: 409,
    userMessage:
      "This discount code has been fully redeemed. Remove it and try again — your card was not charged.",
  },
  // #1775 / #1780 — BookingRuleError codes; the thrown sentence is the copy.
  ...(
    [
      "MENTORSHIP_UNPAID",
      "TRIAL_UNPAID",
      "PAYMENT_ALREADY_EXISTS",
      "ALREADY_PAID",
      "REFUND_WINDOW_CLOSED",
      "SESSION_NOT_CANCELLABLE",
      // A class with no learner seat is re-planned, never cancelled a session at a time.
      "USE_TIMINGS",
      "MOVE_LIMIT_REACHED",
      "EXTRA_SESSION_NOT_ALLOWED",
      "EXTRA_SESSIONS_USED_UP",
      "MAKEUP_WINDOW_LAPSED",
      "MAKEUP_EXISTS",
      "MAKEUP_NOT_SKIPPABLE",
      "EXIT_NOT_AVAILABLE",
      "EXIT_WAITS_FOR_VERDICT",
      "MAKEUP_SKIP_WAITS_FOR_VERDICT",
      "BACKUP_INTEREST_CAP",
      // #1819 — class batch enrolment closed, or re-priced mid-checkout.
      "ENROLMENT_CLOSED",
      "CLASS_NOT_SCHEDULED",
      "SEAT_SESSIONS_UNKNOWN",
      "CLASS_PRICE_CHANGED",
      // A webinar whose session has started is no longer sold.
      "WEBINAR_STARTED",
      // mentorship renewal already linked to an active successor.
      "ALREADY_RENEWED",
      // A refunded seat cannot be bought again yet; a paused or unverified expert takes no new booking.
      "SEAT_REBUY_UNSUPPORTED",
      // A 1:1 over a class or webinar seat the buyer holds, not confirmed yet.
      "SEAT_CLASH_UNCONFIRMED",
      "NOT_ACCEPTING_BOOKINGS",
      "EXPERT_NOT_VERIFIED",
      // A mentorship session going back to the plan.
      "RETURN_WINDOW_CLOSED",
      "RETURN_CAP_REACHED",
      "RETURN_RESCHEDULE_OPEN",
      "SESSION_NOT_RETURNABLE",
      // A plan session the expert drops back to the plan.
      "SESSION_DROP_CAP_REACHED",
      "SESSION_DROP_RESCHEDULE_OPEN",
      "SESSION_DROP_STARTED",
      "SESSION_DROP_STRIKE_UNCONFIRMED",
      "SESSION_NOT_DROPPABLE",
      // A free rebook of an incident-voided session, or its refund-now twin.
      "INCIDENT_REMEDY_CLOSED",
      "INCIDENT_REMEDY_WRONG_KIND",
      "INCIDENT_REBOOK_SLOT_UNAVAILABLE",
    ] as const
  ).map((code) => ({
    code,
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 409,
  })),
  {
    code: "INVALID_RENEWAL_SOURCE",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 400,
  },
  {
    code: "INVALID_PLAN_START",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 400,
  },
  {
    code: "INCIDENT_REMEDY_NOT_FOUND",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 404,
  },
  {
    code: "BACKUP_WINDOW_PAST",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 400,
  },
  // A host-set event time off the half-hour grid or too close to now.
  {
    code: "EVENT_TIME_INVALID",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 400,
  },
  // A published plan's cadence that no week of the expert's published hours can hold.
  {
    code: "PLAN_NOT_FEASIBLE",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 422,
  },
  // The buyer's account is erased or waits for its erasure.
  {
    code: "ACCOUNT_CLOSING",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 409,
  },
  // The buyer already holds a live seat on this webinar or class.
  {
    code: "ALREADY_REGISTERED",
    errorType: ErrorTypes.DUPLICATE_REGISTRATION,
    httpStatus: 409,
  },
  {
    code: "WINDOW_DURATION_MISMATCH",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 400,
  },
  // A seat checkout that sent its own start or end time; the event sets the time.
  {
    code: "EVENT_SEAT_TIMES_SENT",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 400,
    userMessage: EVENT_SEAT_TIMES_SENT_MESSAGE,
  },
  // A seat checkout whose event is not on the plan it names.
  {
    code: "PLAN_EVENT_MISMATCH",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 409,
    userMessage:
      "This session no longer matches its plan. Refresh and try again.",
  },
  // a new sale against a DRAFT 1:1 or mentorship plan.
  {
    code: "PLAN_NOT_PUBLISHED",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 409,
    userMessage: "This plan isn't available to book right now.",
  },
  // A new sale against an archived plan.
  {
    code: "PLAN_ARCHIVED",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 409,
    userMessage: "This plan is no longer offered, so it can't be booked.",
  },
  // A non-marketplace plan bought outside the org that offers it.
  {
    code: "PLAN_NOT_AVAILABLE_TO_ORG",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 409,
  },
  {
    code: "PAYMENT_LINK_FAILED",
    errorType: ErrorTypes.BOOKING_RULE,
    httpStatus: 502,
  },
  {
    code: "SEAT_HOLD_LAPSED",
    errorType: ErrorTypes.SEAT_HOLD_LAPSED,
    httpStatus: 409,
    userMessage:
      "Your seat was held for a while, but payment didn't open in time. Your card was not charged — start checkout again.",
  },
  {
    code: "DISCOUNT_NOT_APPLICABLE",
    errorType: ErrorTypes.DISCOUNT_NOT_APPLICABLE,
    httpStatus: 409,
    userMessage:
      "This code can't be used on this expert's sessions. Remove it and try again — your card was not charged.",
  },
  {
    code: "DISCOUNT_PRICE_CHANGED",
    errorType: ErrorTypes.DISCOUNT_PRICE_CHANGED,
    httpStatus: 409,
    userMessage:
      "The price changed because your discount code changed. Check the new total before you pay. Your card was not charged.",
  },
  {
    code: "GST_REGISTRATION_REQUIRED",
    errorType: ErrorTypes.GST_REGISTRATION_REQUIRED,
    httpStatus: 403,
    userMessage:
      "Booking on your organisation's account isn't available yet. You can still pay yourself.",
  },
  {
    code: "GST_CONFIG_INVALID",
    errorType: ErrorTypes.GST_CONFIG_INVALID,
    httpStatus: 503,
    userMessage:
      "Checkout is temporarily unavailable. Please try again later — you were not charged.",
  },
  {
    code: "CHECKOUT_IN_PROGRESS",
    errorType: ErrorTypes.CHECKOUT_IN_PROGRESS,
    httpStatus: 409,
    userMessage:
      "Your checkout is still being prepared. Try again in a moment — your card was not charged.",
  },
] as const satisfies ReadonlyArray<BusinessErrorEntry>;

export type BusinessErrorCode = (typeof BUSINESS_ERROR_ENTRIES)[number]["code"];

export const BUSINESS_ERROR_CODES: ReadonlyArray<
  BusinessErrorEntry & { code: BusinessErrorCode }
> = BUSINESS_ERROR_ENTRIES;

/**
 * True when an error's `code` is one this module already resolves to a status
 * and a toast.
 *
 * #1458 — the checkout transaction's catch has to decide whether an error is
 * safe to rethrow unchanged. Asking "is this code registered?" is the same
 * question the classifier answers a moment later, so the two can never disagree
 * about which refusals reach the buyer intact.
 */
export function isBusinessErrorCode(code: unknown): code is BusinessErrorCode {
  return (
    typeof code === "string" &&
    BUSINESS_ERROR_CODES.some((entry) => entry.code === code)
  );
}

/** An error that carries a registered business code: a refusal to answer with, never a fault. */
export function isBusinessRefusal(
  error: unknown,
): error is { code: BusinessErrorCode } {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    isBusinessErrorCode(error.code)
  );
}

/**
 * Read a string `code` off an error without importing the class that set it —
 * the toast map re-exports this module into client bundles, so it must stay
 * free of server-side payment imports.
 */
function readErrorCode(error: Error): string | undefined {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Resolve an error's machine-readable `code` to a classification, or
 * `undefined` when the code is absent or not one we recognise. Kept out of
 * `classifyError` so that function stays under the cognitive-complexity bar.
 */
function classifyByErrorCode(error: Error): ClassifiedError | undefined {
  const code = readErrorCode(error);
  if (!code) return undefined;
  const typed = BUSINESS_ERROR_CODES.find((entry) => entry.code === code);
  if (!typed) return undefined;
  return {
    errorMessage: typed.userMessage ?? error.message,
    errorType: typed.errorType,
    isBusinessError: true,
    httpStatus: typed.httpStatus,
  };
}

// ============================================================================
// Classifier
// ============================================================================

export interface ClassifiedError {
  /** Message to return to the client */
  errorMessage: string;
  /** Machine-readable error type for frontend toast mapping */
  errorType: ErrorType;
  /** true = expected rejection (warn), false = unexpected (error) */
  isBusinessError: boolean;
  /** Suggested HTTP status code */
  httpStatus: number;
}

/** The copy an unrecognised failure answers with; its own message never reaches the client. */
export const UNEXPECTED_ERROR_MESSAGE =
  "Something went wrong. Please try again.";

/** A reported fault's copy with the first eight characters of its Sentry event id. */
export function withErrorReference(
  message: string,
  errorId: string | undefined,
): string {
  return errorId ? `${message} Reference: ${errorId.slice(0, 8)}.` : message;
}

/**
 * Classify an Error into a structured result for logging and response.
 *
 * @param error  - The caught error (can be any type)
 * @param fallbackMessage - Default message if error is not an Error instance
 */
export function classifyError(
  error: unknown,
  fallbackMessage = "An unexpected error occurred",
): ClassifiedError {
  if (!(error instanceof Error)) {
    return {
      errorMessage: fallbackMessage,
      errorType: ErrorTypes.UNKNOWN,
      isBusinessError: false,
      httpStatus: 500,
    };
  }

  const msg = error.message;

  // 1. Typed errors win over every message pattern below.
  const typed = classifyByErrorCode(error);
  if (typed) return typed;

  // 2. Check infrastructure patterns (these override user message)
  for (const { patterns, errorType, userMessage } of INFRA_ERROR_PATTERNS) {
    if (patterns.some((p) => msg.includes(p))) {
      return {
        errorMessage: userMessage,
        errorType,
        isBusinessError: false,
        httpStatus: 500,
      };
    }
  }

  // 3. Check business-logic patterns (pass through original message)
  const lowerMsg = msg.toLowerCase();
  for (const { pattern, errorType } of BUSINESS_ERROR_PATTERNS) {
    if (lowerMsg.includes(pattern)) {
      return {
        errorMessage: msg,
        errorType,
        isBusinessError: true,
        httpStatus:
          errorType === ErrorTypes.LOCK_CONTENTION
            ? 409
            : errorType === ErrorTypes.UNSUPPORTED_CONFIG
              ? 422
              : 400,
      };
    }
  }

  // 4. Unrecognised: the raw message stays in the server log and Sentry.
  return {
    errorMessage: UNEXPECTED_ERROR_MESSAGE,
    errorType: ErrorTypes.UNKNOWN,
    isBusinessError: false,
    httpStatus: 500,
  };
}

// ============================================================================
// Logger helper
// ============================================================================

/**
 * Log a classified error with the right severity. Console only: the caller
 * reports the fault to Sentry once, through `reportSentryError`.
 *
 * @param tag     - Short route identifier, e.g. "Checkout", "Refunds"
 * @param result  - Output from classifyError()
 * @param error   - The original error (only printed for unexpected errors)
 */
export function logClassifiedError(
  tag: string,
  result: ClassifiedError,
  error: unknown,
): void {
  if (result.isBusinessError) {
    console.warn(`[${tag}] Business rule blocked: ${result.errorMessage}`);
  } else {
    console.error(`[${tag}] Unexpected error:`, error);
  }
}
