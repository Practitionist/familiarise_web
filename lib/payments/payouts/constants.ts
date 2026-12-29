import type { DigitalProductCategory } from "@prisma/client";

/**
 * Payout-related constants used across the payout system
 */

// ============================================================================
// Platform Revenue Share
// ============================================================================

export const PAYOUT_CONSTANTS = {
  /** Platform fee percentage (20%) */
  PLATFORM_FEE_PERCENTAGE: 20,

  /** Expert share percentage (80%) */
  EXPERT_SHARE_PERCENTAGE: 80,

  /** Minimum payout amount in paise (₹250) */
  MINIMUM_PAYOUT_AMOUNT: 25000,

  /** Hold periods in hours before earnings become payable */
  HOLD_PERIOD_HOURS: {
    CONSULTATION: 48, // covers the 48-hour scope-claim window after a 1:1
    WEBINAR: 48, // 48 hours after webinar ends
    MENTORSHIP: 168, // 7 days for subscriptions
    CLASS: 24, // a seat sold before class pay per session, after the last session
    DIGITAL_PRODUCT: 168, // 7 days after a digital product sale
  } as const,

  /** A class seat's share of one session, after that session ended. */
  CLASS_SESSION_HOLD_HOURS: 168,

  /** Maximum retry attempts for failed payouts */
  MAX_RETRY_ATTEMPTS: 3,

  /** Extra hold days on a new expert's earnings. */
  NEW_EXPERT_EXTRA_HOLD_DAYS: 3,
  /** An expert is new while their first paid earning is younger than this. */
  NEW_EXPERT_TENURE_DAYS: 30,
  /** ...or while their lifetime non-refunded share is below this (₹10,000). */
  NEW_EXPERT_LIFETIME_SHARE_PAISE: 1_000_000,

  /** A payout above this multiple of the expert's largest completed payout waits for a person. */
  LARGEST_COMPLETED_MULTIPLE: 3,
} as const;

/**
 * How long after each failed attempt a transient failure waits before its retry: attempt 2 an hour after
 * attempt 1 failed, attempt 3 six hours after attempt 2 failed. Three attempts in all, held by `expert_payout_attempt_chain`.
 */
export const TRANSIENT_RETRY_DELAYS_MS = [
  60 * 60_000,
  6 * 60 * 60_000,
] as const;
export const MAX_PAYOUT_ATTEMPTS = TRANSIENT_RETRY_DELAYS_MS.length + 1;

/** The administrator-set payout controls; a null cap is no cap. */
export interface PayoutControlValues {
  payoutsStopped: boolean;
  autoApproveLimitPaise: number;
  perPayoutCapPaise: number | null;
  platformDailyCapPaise: number | null;
  expertDailyCapPaise: number | null;
}

/** The controls while no PlatformPayoutConfig row is stored: nothing is approved automatically. */
export const PAYOUT_CONTROLS_START: Readonly<PayoutControlValues> = {
  payoutsStopped: false,
  autoApproveLimitPaise: 0,
  perPayoutCapPaise: 500_000,
  platformDailyCapPaise: 2_500_000,
  expertDailyCapPaise: 1_000_000,
};

/** A cap, when set, is never below the smallest payout. */
export const PAYOUT_CAP_FLOOR_PAISE = PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT;

/** The line on each available row while the stop switch or a pause holds payouts; it never says which. */
export const PAYOUTS_PAUSED_SHORT = "Payouts are paused at the moment.";

/** The one sentence a payee reads while the stop switch or a pause holds their payout; it never says which. */
export const PAYOUTS_PAUSED_MESSAGE = `${PAYOUTS_PAUSED_SHORT} Your balance is unchanged. Contact support if you have a question.`;

// ============================================================================
// GST/Tax Constants
// ============================================================================

export const TAX_CONSTANTS = {
  /** GST rate for consulting services (18%) */
  GST_RATE: 18,

  /** SAC 999293: commercial training and coaching services (the platform default). */
  SAC_CODE: "999293",

  /** SAC codes keyed by service type; 998311 (management consulting) is not emitted yet. */
  HSN_CODES: {
    CONSULTING: "999293", // commercial training and coaching services
    EDUCATION: "999294", // other education and training services n.e.c.
    TRAINING: "999295", // services involving conduct of examinations for admission
  } as const,
} as const;

/** Digital product SAC by category, pending CA sign-off: 998431 text downloads, 998439 other content. */
export const DIGITAL_PRODUCT_SAC_CODES = {
  DOCUMENT: "998431",
  TEMPLATE: "998431",
  ARCHIVE: "998439",
  IMAGE: "998439",
  AUDIO: "998439",
  VIDEO: "998439",
} as const satisfies Record<DigitalProductCategory, string>;

// ============================================================================
// Payout Modes
// ============================================================================

export const PAYOUT_MODES = {
  /** IMPS: Instant transfer up to ₹5L */
  IMPS_LIMIT: 50000000, // ₹5L in paise

  /** RTGS: Real-time for amounts > ₹2L */
  RTGS_MIN: 20000000, // ₹2L in paise
} as const;

// ============================================================================
// Type exports for TypeScript
// ============================================================================

export type AppointmentType = keyof typeof PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS;
