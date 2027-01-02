import type { DisputeStatus, Prisma, RefundStatus } from "@prisma/client";

/**
 * #1846 N2 — the durable marker of a capture the confirmation pipeline must
 * give back.
 *
 * Five Phase-2 branches refund a capture that funds no booking (a capture
 * after the hold was released, an amount mismatch, a capture after the
 * booking was cancelled, a double-booking loser and a GiST-overlap loser).
 * Each calls the refund door once, after commit. Phase 1 stamps this prefix
 * on `Payment.description` in the same transaction that decides the refund,
 * so the pending refund survives a failed gateway call or a killed function,
 * and `scripts/payments/retry-auto-refunds.ts` drives it to completion. A
 * settled refund rewrites the prefix to {@link AUTO_REFUNDED_PREFIX}.
 */

export const AUTO_REFUND_PENDING_PREFIX = "Auto-refund pending:";
export const AUTO_REFUNDED_PREFIX = "Auto-refunded:";
/**
 * The sweep gave up after its attempt budget; an operator refunds by hand.
 * Leaving the pending prefix would retry (and notify the payer of a failed
 * refund) forever.
 */
export const AUTO_REFUND_STUCK_PREFIX = "Auto-refund stuck:";

/** The reason of a capture that landed after its hold was released: it is refunded and never booked. */
export const HOLD_RELEASED_NOTE = "whose hold was already released";

/** The reason of a capture whose payment has no booking linked: it is refunded and never booked. */
export const NO_BOOKING_NOTE = "payment with no booking linked";

/** The refund a capture's marker says is on its way or done, read as the checkout replay reads it; null for none. */
export function autoRefundMoneyState(
  description: string | null,
): "REFUND_PENDING" | "REFUNDED" | null {
  if (description?.startsWith(AUTO_REFUND_PENDING_PREFIX)) {
    return "REFUND_PENDING";
  }
  if (description?.startsWith(AUTO_REFUNDED_PREFIX)) return "REFUNDED";
  return null;
}

/** A settled digital product sale: appointment-less by design, so never an orphan. */
export const DIGITAL_PRODUCT_SALE_PREFIX = "Digital product sale:";

/** A row no sweep can settle; it leaves every sweep's cohort until an operator acts. */
export const MANUAL_RECOVERY_PREFIX = "REQUIRES_MANUAL_RECOVERY:";

/** How the reason of a capture above the price begins; its surplus stays with us until a person refunds it. */
export const OVER_CAPTURE_NOTE = "Over-capture surplus";

/** A capture the pipeline gives back: it funds no booking. */
const AUTO_REFUND_PREFIXES = [
  AUTO_REFUND_PENDING_PREFIX,
  AUTO_REFUNDED_PREFIX,
  AUTO_REFUND_STUCK_PREFIX,
];

/**
 * What a succeeded capture's marker says: it is going back, it was left to a person (a booked payment whose
 * earnings had no expert carries it too, so only the seat tells the two apart), or nothing.
 */
export function captureMarker(
  description: string | null,
): "GOING_BACK" | "LEFT_TO_A_PERSON" | null {
  if (AUTO_REFUND_PREFIXES.some((prefix) => description?.startsWith(prefix))) {
    return "GOING_BACK";
  }
  return description?.startsWith(MANUAL_RECOVERY_PREFIX)
    ? "LEFT_TO_A_PERSON"
    : null;
}

/**
 * SUCCEEDED rows another owner settles (digital product sales and every
 * auto-refund marker): the orphan sweeps neither page, link nor refund them, and a HELD
 * seat on one opens no room.
 */
export const notSettledElsewhereWhere: Prisma.PaymentWhereInput =
  descriptionWithoutPrefixes([
    ...AUTO_REFUND_PREFIXES,
    DIGITAL_PRODUCT_SALE_PREFIX,
    MANUAL_RECOVERY_PREFIX,
  ]);

/** Captures no auto-refund marker sends back. */
export const noAutoRefundMarkerWhere: Prisma.PaymentWhereInput =
  descriptionWithoutPrefixes(AUTO_REFUND_PREFIXES);

function descriptionWithoutPrefixes(
  prefixes: readonly string[],
): Prisma.PaymentWhereInput {
  return {
    OR: [
      { description: null },
      {
        NOT: prefixes.map((prefix) => ({
          description: { startsWith: prefix },
        })),
      },
    ],
  };
}

export const REFUND_STATUSES_RETURNING_MONEY: RefundStatus[] = [
  "PENDING",
  "SUCCEEDED",
];
/** Disputes that leave the captured money with the platform. */
const DISPUTES_KEEPING_MONEY: DisputeStatus[] = [
  "WON",
  "CLOSED",
  "WARNING_CLOSED",
];

/**
 * A capture kept for its booking: no owed-refund or auto-refund marker and no
 * dispute that is open or lost. Partial refunds are not excluded here.
 */
export const keptCaptureWhere: Prisma.PaymentWhereInput = {
  ...noAutoRefundMarkerWhere,
  refundOwedKey: null,
  disputes: { none: { status: { notIn: DISPUTES_KEEPING_MONEY } } },
};

/** A capture whose money is all still here: kept, and no refund pending or paid. */
export const unreturnedCaptureWhere: Prisma.PaymentWhereInput = {
  ...keptCaptureWhere,
  refunds: { none: { status: { in: REFUND_STATUSES_RETURNING_MONEY } } },
};

/**
 * The double-booking loser also holds tentative slots that are released once
 * the money is back, so the retry sweep has to recognise it.
 */
export const DOUBLE_BOOKING_BLOCKED_NOTE =
  "double-booking blocked at confirmation";

/** Why a confirmation refused a captured payment, as its marker states it. */
export function refusedConfirmationNote(refusal: {
  doubleBookingBlocked?: boolean;
  seatReleased?: boolean;
  sessionStarted?: boolean;
}): string {
  if (refusal.doubleBookingBlocked) return DOUBLE_BOOKING_BLOCKED_NOTE;
  if (refusal.seatReleased) return "capture landed after the seat was released";
  if (refusal.sessionStarted) return "capture landed after the session started";
  return "capture landed after the booking was cancelled";
}

/** The pending marker for one refund reason. */
export function autoRefundPendingDescription(reason: string): string {
  return `${AUTO_REFUND_PENDING_PREFIX} ${reason}. Booking NOT confirmed.`;
}

/** A capture refunded in full at once: its marker, with no pending step. */
export function autoRefundedDescription(reason: string): string {
  return `${AUTO_REFUNDED_PREFIX} ${reason}. Booking NOT confirmed.`;
}

/** A row left to a person: `rest` is the reason and what it means for the booking. */
export function manualRecoveryDescription(rest: string): string {
  return `${MANUAL_RECOVERY_PREFIX} ${rest}`;
}

function swapPrefix(pending: string, prefix: string): string {
  return pending.startsWith(AUTO_REFUND_PENDING_PREFIX)
    ? `${prefix}${pending.slice(AUTO_REFUND_PENDING_PREFIX.length)}`
    : pending;
}

/**
 * Settled form of a pending marker. Over-capture surpluses transition to
 * REQUIRES_MANUAL_RECOVERY so operators recover the excess above expectedAmount.
 */
export function settledAutoRefundDescription(pending: string): string {
  if (
    pending.startsWith(`${AUTO_REFUND_PENDING_PREFIX} ${OVER_CAPTURE_NOTE}`)
  ) {
    return swapPrefix(pending, MANUAL_RECOVERY_PREFIX);
  }
  return swapPrefix(pending, AUTO_REFUNDED_PREFIX);
}

/** The given-up form of a pending marker, keeping its reason. */
export function stuckAutoRefundDescription(pending: string): string {
  return swapPrefix(pending, AUTO_REFUND_STUCK_PREFIX);
}
