import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import type { z } from "zod";
import prisma from "@/lib/prisma";
import type { checkoutSchema } from "@/schemas/checkout";
import {
  checkoutGatewayDeadline,
  isUnimplementedGateway,
} from "@/lib/payments/constants";
import { isPreMintIntent } from "@/lib/payments/pre-mint-intent";
import { seatOrderAbandoned } from "@/lib/payments/checkout/request-deadline";
import { exceedsShownTotal } from "@/lib/payments/checkout/shown-total";
import { liveParticipant } from "@/lib/booking/participants";
import { ErrorTypes } from "@/lib/errors/classification/payment-error-classification";
import {
  AUTO_REFUNDED_PREFIX,
  AUTO_REFUND_PENDING_PREFIX,
  AUTO_REFUND_STUCK_PREFIX,
  MANUAL_RECOVERY_PREFIX,
  REFUND_STATUSES_RETURNING_MONEY,
} from "@/lib/payments/webhooks/auto-refund-marker";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { sessionNumberSet } from "@/lib/booking/class-enrolment";
import { planTermsKey } from "@/lib/booking/entitlement";

type CheckoutInput = z.infer<typeof checkoutSchema>;

/** What became of a paid checkout, read from its own rows. */
export type PaidReplayOutcome =
  "booked" | "refunded" | "being_refunded" | "needs_support" | "ended";

/**
 * The outcome of a SUCCEEDED payment. A capture-race marker speaks first (it
 * means the money funded no booking), then a full refund, then the buyer's
 * live seat; a refund on its way or already paid explains a booking that ended.
 * A zero-amount payment took no money, so its ended booking owes nothing back.
 */
function paidReplayOutcome(row: {
  amountPaise: number;
  description: string | null;
  refundOwedKey: string | null;
  refunds: { status: string; amountPaise: number }[];
  appointment: { deletedAt: Date | null; participants: unknown[] } | null;
}): PaidReplayOutcome {
  const marker = row.description ?? "";
  if (marker.startsWith(AUTO_REFUND_PENDING_PREFIX)) return "being_refunded";
  if (marker.startsWith(AUTO_REFUNDED_PREFIX)) return "refunded";
  if (
    marker.startsWith(AUTO_REFUND_STUCK_PREFIX) ||
    marker.startsWith(MANUAL_RECOVERY_PREFIX)
  ) {
    return "needs_support";
  }
  const refundedPaise = row.refunds
    .filter((r) => r.status === "SUCCEEDED")
    .reduce((sum, r) => sum + r.amountPaise, 0);
  if (row.amountPaise > 0 && refundedPaise >= row.amountPaise)
    return "refunded";
  const live =
    row.appointment !== null &&
    row.appointment.deletedAt === null &&
    row.appointment.participants.length > 0;
  if (live) return "booked";
  if (row.amountPaise <= 0) return "ended";
  if (
    row.refundOwedKey !== null ||
    row.refunds.some((r) => r.status === "PENDING")
  ) {
    return "being_refunded";
  }
  return refundedPaise > 0 ? "refunded" : "needs_support";
}

/** The refusal a replay answers for a paid checkout that has no live booking. */
const UNBOOKED_REPLAY: Record<
  Exclude<PaidReplayOutcome, "booked">,
  { errorType: string; error: string }
> = {
  refunded: {
    errorType: ErrorTypes.CHECKOUT_REFUNDED,
    error:
      "This payment was refunded, so nothing is booked. Refresh the page to book again.",
  },
  being_refunded: {
    errorType: ErrorTypes.CHECKOUT_REFUND_IN_PROGRESS,
    error:
      "A refund for this payment is on its way, so this checkout is closed. You do not need to pay again; refresh the page to start a new booking.",
  },
  ended: {
    errorType: ErrorTypes.CHECKOUT_BOOKING_ENDED,
    error:
      "This booking has ended and nothing was charged. Refresh the page to book again.",
  },
  needs_support: {
    errorType: ErrorTypes.CHECKOUT_NEEDS_SUPPORT,
    error:
      "You were charged for this checkout but it has no active booking. Please contact support and do not pay again; we will put it right.",
  },
};

/** The key's own attempt is not this request, or died before its order: the caller checks out afresh. */
export interface NewCheckoutAttempt {
  newAttempt:
    "inputs_changed" | "order_above_shown_total" | "order_never_created";
  /** What the key's own payment charges: the last total this checkout asked the buyer for. */
  lastTotalPaise: number;
  /** The key's own payment. */
  paymentId: string;
  /** The attempt this read saw on it: a re-bought seat keeps the row and changes this. */
  paymentIntent: string;
}

// #828 — replay the original checkout response for a duplicate attempt. The
// stored Payment carries enough for the client to reopen the gateway with the
// SAME order instead of minting (and possibly paying) a second one. Scoped to
// the caller's userId so a guessed key can't read someone else's payment.
// Exported for the #828 regression tests; the checkout route is the prod caller.
export async function replayByIdempotencyKey(
  userId: string,
  key: string,
  fingerprint: string,
  /** The total the page shows now; an open order above it is never handed back. */
  shownTotalPaise?: number,
  /** Judges the plan of an open mentorship order again before it is handed back; throws when it no longer stands. */
  judgePlan?: (mentorshipId: string) => Promise<void>,
): Promise<NextResponse | NewCheckoutAttempt | null> {
  // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
  const existing = await prisma.payment.findFirst({
    where: { clientIdempotencyKey: key, userId },
    select: {
      id: true,
      requestFingerprint: true,
      paymentIntent: true,
      paymentStatus: true,
      paymentGateway: true,
      amountPaise: true,
      appointmentId: true,
      isMockPayment: true,
      expiresAt: true,
      description: true,
      refundOwedKey: true,
      refunds: {
        where: { status: { in: REFUND_STATUSES_RETURNING_MONEY } },
        select: { status: true, amountPaise: true },
      },
      appointment: {
        select: {
          deletedAt: true,
          appointmentType: true,
          mentorship: { select: { id: true } },
          // The caller's own seat or party row, while it is live.
          participants: {
            where: liveParticipant(userId),
            select: { id: true },
            take: 1,
          },
        },
      },
    },
  });
  if (!existing) return null;
  const lastTotalPaise = Number(existing.amountPaise);
  const newAttempt = (
    reason: NewCheckoutAttempt["newAttempt"],
  ): NewCheckoutAttempt => ({
    newAttempt: reason,
    lastTotalPaise,
    paymentId: existing.id,
    paymentIntent: existing.paymentIntent,
  });
  if (
    existing.requestFingerprint &&
    existing.requestFingerprint !== fingerprint
  ) {
    return newAttempt("inputs_changed");
  }
  if (existing.paymentStatus === "SUCCEEDED") {
    const outcome = paidReplayOutcome({
      ...existing,
      amountPaise: Number(existing.amountPaise),
    });
    if (outcome !== "booked") {
      return NextResponse.json(
        {
          ...UNBOOKED_REPLAY[outcome],
          outcome,
          timestamp: new Date().toISOString(),
        },
        { status: 409 },
      );
    }
    return NextResponse.json({
      success: true,
      reused: true,
      skipPayment: true,
      outcome,
      appointmentId: existing.appointmentId ?? undefined,
      message: "This checkout was already completed.",
    });
  }
  // The first attempt's seat is committed and its order still being minted.
  if (
    existing.paymentStatus === "PENDING" &&
    isPreMintIntent(existing.paymentIntent)
  ) {
    // Its request died first: nothing is left to wait for.
    if (seatOrderAbandoned(existing)) return newAttempt("order_never_created");
    return NextResponse.json(
      {
        error: "Your checkout is still being prepared. Try again in a moment.",
        errorType: "CHECKOUT_IN_PROGRESS",
        retryAfter: 2,
      },
      { status: 409, headers: { "Retry-After": "2" } },
    );
  }
  // Only an implemented gateway minted a resumable order; any other PENDING row gets the 409.
  if (
    existing.paymentStatus === "PENDING" &&
    !isUnimplementedGateway(existing.paymentGateway)
  ) {
    const gatewayDeadline = existing.expiresAt
      ? checkoutGatewayDeadline(
          existing.expiresAt,
          existing.appointment?.appointmentType,
        )
      : null;
    // Past its gateway deadline the order cannot be paid; the next attempt's order reuse supersedes the row.
    if (gatewayDeadline && gatewayDeadline.getTime() <= Date.now()) {
      return NextResponse.json(
        {
          error:
            "Your reserved time ran out before this payment finished. Wait a few minutes, then press Pay to start a new checkout.",
          errorType: ErrorTypes.CHECKOUT_HOLD_EXPIRED,
          timestamp: new Date().toISOString(),
        },
        { status: 409 },
      );
    }
    // The price fell since this order was created; order reuse retires it for one at the shown total.
    if (exceedsShownTotal(lastTotalPaise, shownTotalPaise)) {
      return newAttempt("order_above_shown_total");
    }
    const plan = existing.appointment?.mentorship;
    if (plan) await judgePlan?.(plan.id);
    return NextResponse.json({
      success: true,
      reused: true,
      orderId: existing.paymentIntent,
      // The row the buyer's "Cancel checkout" releases.
      paymentId: existing.id,
      paymentIntent: { id: existing.paymentIntent, client_secret: null },
      amount: Number(existing.amountPaise),
      currency: SETTLEMENT_CURRENCY,
      isMockPayment: existing.isMockPayment,
      // Checkout's `timeout` is sized to the same gateway deadline a fresh attempt answers.
      holdExpiresAt: gatewayDeadline?.toISOString() ?? null,
      message: "Resuming your in-progress checkout.",
    });
  }
  // Terminal (FAILED/CANCELED/...) — this logical attempt is dead; the client
  // must mint a fresh key for a new attempt (the wallet top-up contract).
  return NextResponse.json(
    {
      error:
        "A previous attempt for this checkout already failed. Refresh and try again.",
      errorType: "IDEMPOTENT_REPLAY_TERMINAL",
      timestamp: new Date().toISOString(),
    },
    { status: 409 },
  );
}

/**
 * The priced inputs behind one checkout attempt. A replay under the same key
 * with a different fingerprint (a coupon, credits, org, window or a class's
 * shown sessions changed) is a new attempt, never the old order.
 */
export function checkoutRequestFingerprint(input: CheckoutInput): string {
  const priced = [
    input.appointmentType,
    input.planId,
    input.eventId ?? "",
    instantKey(input.startsAt),
    instantKey(input.endsAt),
    instantKey(input.schedulingPeriodStartsAt),
    input.discountCode?.trim().toUpperCase() ?? "",
    input.useReferralCredits === true ? "credits" : "",
    input.organizationId ?? "",
    input.renewsMentorshipId ?? "",
  ];
  // A class attempt is also the session numbers its page showed.
  if (input.classSessionsShown) {
    priced.push(sessionNumberSet(input.classSessionsShown).join(","));
  }
  // A replay would drop the confirmation; order reuse keeps it on the booking.
  if (input.acceptSeatClash) priced.push("over-own-seat");
  if (input.acceptedUnplacedSessions) {
    priced.push(`unplaced:${input.acceptedUnplacedSessions}`);
  }
  if (input.planTermsShown) {
    priced.push(`terms:${planTermsKey(input.planTermsShown)}`);
  }
  return createHash("sha256").update(JSON.stringify(priced)).digest("hex");
}

/** One spelling per instant, so `…:00Z` and `…:00.000Z` fingerprint alike. */
function instantKey(value: string | null | undefined): string {
  if (!value) return "";
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? value : new Date(ms).toISOString();
}
