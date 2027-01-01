"use client";

import * as Sentry from "@sentry/nextjs";
import { createElement, useMemo, useRef, type ReactElement } from "react";
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { isExpectedRefusal } from "@/lib/errors/client-refusal";
import { getErrorToast } from "@/lib/errors/mapping/payment-error-toast-map";
import { ErrorTypes } from "@/lib/errors/classification/payment-error-classification";
import {
  ApiResponseError,
  isOutcomeUnknown,
  OUTCOME_UNKNOWN_MESSAGE,
  requireJsonResponse,
} from "@/lib/fetch-helpers";
import { CheckoutInput, checkoutResponseSchema } from "@/schemas/checkout";
import { PaymentGateway } from "@prisma/client";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { checkoutSuccessPath } from "@/lib/payments/pay-link-href";
import { sessionNumberSet } from "@/lib/booking/class-enrolment";
import { planTermsKey } from "@/lib/booking/entitlement";

// #1396 — every checkout page and both gateway components caught an
// unexpected error the same way; centralising it removed the repeated
// three-line block flagged as duplication rather than leaving the copies.
export function reportPaymentsError(error: unknown): void {
  // A refusal (a time not picked, a 4xx answer) is shown, never captured
  // (FAMILIARISE_WEB-3X).
  if (isExpectedRefusal(error)) return;
  Sentry.captureException(
    error instanceof Error ? error : new Error(String(error)),
    {
      tags: { subsystem: "payments" },
    },
  );
}

export function loadScript(src: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve(true);
    script.onerror = () => reject(new Error(`Failed to load script: ${src}`));
    document.body.appendChild(script);
  });
}

// Common error handling logic for checkout pages
export interface CheckoutApiError {
  error?: string;
  errorType?: string;
  message?: string;
  /**
   * The limiter code (RATE_LIMITED on a 429) OR the specific refusal the route
   * typed alongside its coarse `errorType` (SLOT_TOO_SOON, SLOT_NOT_ON_GRID —
   * #1583 E-P1-03). Both are resolved ahead of `errorType`.
   */
  code?: string;
  /** "unknown": the checkout call got no answer and may have committed. */
  outcome?: "unknown";
  /** The refusal as checkout sent it, when it carries more than a message. */
  body?: unknown;
}

/** What `RazorpayCheckout` hands its `onPaymentError`. */
export interface CheckoutPaymentError {
  /** "unknown": the checkout call got no answer and may have committed. */
  outcome?: "unknown";
  description?: string;
  code?: string;
  /** The route's coarse bucket when `code` is a rule code with no toast of its own. */
  errorType?: string;
  reason?: string;
  message?: string;
  /** The checkout's own refusal body, for a typed refusal that carries more than a message. */
  body?: unknown;
}

/** An unknown outcome may have been paid, so it is never shown as a failure or offered a retry. */
const OUTCOME_UNKNOWN_TOAST = {
  title: "Still confirming your payment",
  description: OUTCOME_UNKNOWN_MESSAGE,
};

function isCheckoutApiError(value: unknown): value is CheckoutApiError {
  return (
    typeof value === "object" &&
    value !== null &&
    ("error" in value || "errorType" in value)
  );
}

// The member clears CONSENT_REQUIRED themselves in Settings › Account.
function consentToastAction(consentHref: string): ReactElement {
  return createElement(
    ToastAction,
    {
      altText: "Open your data consent settings",
      onClick: () => window.location.assign(consentHref),
    },
    "Open settings",
  );
}

/** Where a message goes: the toaster, or the box beside the pay button. */
export type Notify = (
  notice: Parameters<ReturnType<typeof useToast>["toast"]>[0],
) => unknown;

export function createHandleApiError(
  toast: Notify,
  consentHref: string | null,
) {
  return (errorData: CheckoutApiError) => {
    if (errorData.outcome === "unknown") {
      toast({ ...OUTCOME_UNKNOWN_TOAST });
      return;
    }
    // Rate-limited: the limiter answers 429 with code RATE_LIMITED — back
    // off with guidance instead of the generic "Something Went Wrong".
    if (
      errorData.code === "RATE_LIMITED" ||
      /too many requests/i.test(errorData.error ?? "")
    ) {
      toast({
        title: "Too many attempts",
        description: "Please wait a moment, then retry.",
        variant: "destructive",
      });
      return;
    }
    const errorMessage = errorData.error || "Operation failed";
    const errorType = errorData.errorType || "UNKNOWN_ERROR";

    // #1583 E-P1-03 — `code` is the specific half of a refusal the route typed
    // (SLOT_TOO_SOON / SLOT_NOT_ON_GRID), and `errorType` beside it is the
    // coarse bucket. Resolving on the bucket alone titled a lead-time refusal
    // "No Longer Available" — a claim about the listing, not about the buyer
    // who sat on the pay page until the minute had passed. `getErrorToast`
    // prefers the code only when the body actually typed one.
    const { title, description } = getErrorToast(
      errorType,
      errorMessage,
      errorData.code,
    );

    toast({
      title,
      description,
      variant: "destructive",
      ...(errorType === ErrorTypes.CONSENT_REQUIRED &&
        consentHref && {
          action: consentToastAction(consentHref),
        }),
    });
  };
}

// #828 — one key per logical checkout attempt (stable across double-clicks
// and network retries within a mount; a fresh mount = a fresh attempt). The
// server CASes on Payment.clientIdempotencyKey and replays the original
// response instead of minting a duplicate order.
function mintClientIdempotencyKey(): string {
  // Random v4, not newId(): an idempotency key.
  return globalThis.crypto?.randomUUID
    ? `ck_${globalThis.crypto.randomUUID().replace(/-/g, "")}`
    : `ck_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

/** The current attempt's key; `forget` ends the attempt so the next call mints a new one. */
export type CheckoutAttemptKey = ((input: CheckoutInput) => string) & {
  forget: () => void;
};

/**
 * The key for this attempt: double-clicks and retries reuse it, and a changed
 * priced input (window, coupon, credits, org, a class's shown sessions, an
 * accepted count of sessions without a time) or shown total mints
 * a fresh one, so the server never replays an order minted for anything else.
 */
export function useCheckoutAttemptKey(): CheckoutAttemptKey {
  const last = useRef<{ priced: string; key: string } | null>(null);
  return useMemo(() => {
    const keyFor = (input: CheckoutInput) => {
      const priced = JSON.stringify([
        input.appointmentType,
        input.planId,
        input.eventId ?? null,
        input.startsAt ?? null,
        input.endsAt ?? null,
        input.schedulingPeriodStartsAt ?? null,
        input.discountCode ?? null,
        input.useReferralCredits === true,
        input.organizationId ?? null,
        input.renewsMentorshipId ?? null,
        input.shownTotalPaise ?? null,
        // A class page that shows other sessions is another attempt.
        input.classSessionsShown
          ? sessionNumberSet(input.classSessionsShown)
          : null,
        input.acceptedUnplacedSessions ?? null,
        input.planTermsShown ? planTermsKey(input.planTermsShown) : null,
      ]);
      if (last.current?.priced !== priced) {
        last.current = { priced, key: mintClientIdempotencyKey() };
      }
      return last.current.key;
    };
    return Object.assign(keyFor, {
      forget: () => {
        last.current = null;
      },
    });
  }, []);
}

// Common API request logic for checkout
export async function makeCheckoutRequest(
  checkoutData: CheckoutInput,
  isMockPayment: boolean,
  clientIdempotencyKey: string,
): Promise<Response> {
  return fetchWithIdentity("/api/checkout", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...checkoutData,
      isMockPayment,
      clientIdempotencyKey,
    }),
  });
}

// ============================================================================
// B5 (booking-journey audit) — flash-sale busy retry
// ============================================================================

/**
 * The two structured 409s the checkout locks return when someone ELSE holds
 * the gate: another buyer holds an event's mutex, or this same account is
 * mid-checkout from another device. Both are transient by design — the holder
 * commits or releases within seconds — yet they used to dead-end as terminal
 * error toasts while the buyer watched a hot slot slip away.
 */
const BUSY_ERROR_TYPES = new Set([
  "EVENT_CHECKOUT_BUSY",
  "LEARNER_BOOKING_BUSY",
  // #1592 A-P1-06 — exhausted Serializable retries; the server already
  // ships `retryAfter: 2` for it (app/api/checkout/route.ts).
  "SERIALIZATION_CONFLICT",
  // A replay while this checkout's seat order is still being minted.
  "CHECKOUT_IN_PROGRESS",
  // A 503: a database timeout before the booking committed.
  "DATABASE_BUSY",
]);

/** Never wait longer than this server-advised pause (function-ceiling friendly). */
const MAX_BUSY_WAIT_SECONDS = 20;

interface BusyBody {
  errorType?: string;
  retryAfter?: number;
}

/** Automatic retries after the first BUSY answer; the idempotency key keeps each one dedupe-safe. */
const MAX_BUSY_RETRIES = 3;

/**
 * Runs one checkout attempt; on a structured BUSY 409 or 503, tells the user what is
 * happening, waits the advised pause (capped, with jitter so a crowd does not
 * return in step) and retries, at most MAX_BUSY_RETRIES times. The same
 * clientIdempotencyKey rides every attempt, so a retry can never mint a
 * duplicate order. The caller's `attempt` closure supplies its own headers/key.
 */
export async function fetchCheckoutWithBusyRetry(
  attempt: () => Promise<Response>,
  notifyBusy: (waitSeconds: number, errorType: string) => void,
): Promise<Response> {
  let response = await attempt();
  for (let retry = 0; retry < MAX_BUSY_RETRIES; retry++) {
    if (response.status !== 409 && response.status !== 503) return response;
    let body: BusyBody;
    try {
      body = (await response.clone().json()) as BusyBody;
    } catch {
      return response;
    }
    const retryAfter = Number(body?.retryAfter);
    if (
      !body?.errorType ||
      !BUSY_ERROR_TYPES.has(body.errorType) ||
      !Number.isFinite(retryAfter)
    ) {
      return response;
    }
    const waitSeconds = Math.min(
      Math.max(1, Math.round(retryAfter)),
      MAX_BUSY_WAIT_SECONDS,
    );
    notifyBusy(waitSeconds, body.errorType);
    const jitterMs = Math.random() * 1000;
    await new Promise((resolve) =>
      setTimeout(resolve, waitSeconds * 1000 + jitterMs),
    );
    response = await attempt();
  }
  return response;
}

/** Shared copy for the during-wait notice so all four surfaces sound alike. */
export function busyRetryToast(
  waitSeconds: number,
  errorType?: string,
): {
  title: string;
  description: string;
} {
  return {
    // A database timeout is load, not another buyer.
    title:
      errorType === "DATABASE_BUSY"
        ? "The booking system is briefly busy"
        : "Almost got it — someone is one step ahead",
    description: `Your card has not been charged. Retrying automatically in ${waitSeconds}s…`,
  };
}

// Common success handling logic for different appointment types
// `navigate` is the caller's SPA navigation (router.push) when available —
// these factories live in a plain client module with no router of their own,
// so without it they fall back to a full navigation to the same destination.
export function createHandleCheckoutSuccess(
  toast: ReturnType<typeof useToast>["toast"],
  appointmentType:
    "CONSULTATION" | "WEBINAR" | "CLASS" | "MENTORSHIP" | "TRIAL",
  navigate?: (url: string) => void,
) {
  return (
    data: { skipPayment?: boolean; [key: string]: unknown },
    isDevMode: boolean = false,
    isMockPayment: boolean = false,
  ) => {
    const typeMessages = {
      CONSULTATION: {
        dev: "Your consultation has been confirmed. Check your dashboard for details.",
        mock: "Mock payment processed. Your consultation has been confirmed. Check your dashboard for details.",
        prod: "Redirecting to secure payment gateway. Complete your payment to confirm the consultation.",
        successTitle: "✅ Consultation Booked Successfully!",
      },
      WEBINAR: {
        dev: "You're registered for the webinar. Check your dashboard for details.",
        mock: "Mock payment processed. Your webinar has been confirmed. Check your dashboard for details.",
        prod: "Redirecting to secure payment gateway. Complete your payment to confirm the registration.",
        successTitle: "✅ Webinar Booked Successfully!",
      },
      CLASS: {
        dev: "You're registered for the class. Check your dashboard for details.",
        mock: "Mock payment processed. Your class has been confirmed. Check your dashboard for details.",
        prod: "Redirecting to secure payment gateway. Complete your payment to confirm the registration.",
        successTitle: "✅ Class Booked Successfully!",
      },
      MENTORSHIP: {
        dev: "Your mentorship has been activated. Check your dashboard for details.",
        mock: "Mock payment processed. Your mentorship has been activated. Check your dashboard for details.",
        prod: "Redirecting to secure payment gateway. Complete your payment to activate the mentorship.",
        successTitle: "✅ Mentorship Activated Successfully!",
      },
      // #1429 — TRIAL is the fifth AppointmentsType and now reaches the
      // branded checkout like the other four, so the lookup below must resolve
      // for it; an absent arm would read `undefined.successTitle` the moment
      // the trial page mints its own order instead of handing off a pay-link.
      TRIAL: {
        dev: "Your trial session is confirmed. Check your dashboard for details.",
        mock: "Mock payment processed. Your trial session is confirmed. Check your dashboard for details.",
        prod: "Redirecting to secure payment gateway. Complete your payment to confirm the trial session.",
        successTitle: "✅ Trial Session Booked Successfully!",
      },
    };

    const messages = typeMessages[appointmentType];

    if (isDevMode || isMockPayment) {
      // Development mode or mock payment - direct booking success
      toast({
        title: messages.successTitle,
        description: isMockPayment
          ? messages.mock
          : data.skipPayment
            ? messages.dev
            : `Payment processed successfully. ${messages.dev}`,
        variant: "default",
      });

      // Redirect after a short delay (SPA navigation when the caller passed
      // router.push, same destination otherwise)
      setTimeout(() => {
        if (navigate) navigate("/dashboard");
        else window.location.href = "/dashboard";
      }, 2000);
    } else {
      // Production mode - payment initiated success
      toast({
        title: "🚀 Payment Initiated!",
        description: messages.prod,
        variant: "default",
      });
    }
  };
}

// Unified workflow - payment gateway processing with mock payment support
export async function handleUnifiedCheckout(
  checkoutData: CheckoutInput,
  gateway: PaymentGateway,
  handleApiError: (errorData: CheckoutApiError) => void,
  handleCheckoutSuccess: (
    data: { skipPayment?: boolean; [key: string]: unknown },
    isDevMode?: boolean,
    isMockPayment?: boolean,
  ) => void,
  isMockPayment: boolean,
  clientIdempotencyKey: string,
): Promise<void> {
  const response = await makeCheckoutRequest(
    checkoutData,
    isMockPayment,
    clientIdempotencyKey,
  );

  // Edge 504s/HTML error pages throw out of response.json(): never let a
  // SyntaxError reach the buyer as a "payment failed" decline — a timeout is
  // not a decline, and the charge state is unknown, not failed (#1696). A
  // refusal the route wrote keeps its sentence, code and errorType.
  let rawData: unknown;
  try {
    rawData = await requireJsonResponse(response, "Checkout request failed");
  } catch (error) {
    if (error instanceof ApiResponseError) {
      handleApiError(
        isOutcomeUnknown(error)
          ? { outcome: "unknown", error: OUTCOME_UNKNOWN_MESSAGE }
          : {
              ...(isCheckoutApiError(error.body) ? error.body : {}),
              error: error.message,
              code: error.code,
            },
      );
      return; // Toast already shown — don't throw to avoid double toast + console overlay
    }
    throw error;
  }

  if (!response.ok) {
    handleApiError(
      isCheckoutApiError(rawData)
        ? rawData
        : { error: "Checkout request failed" },
    );
    return; // Toast already shown — don't throw to avoid double toast + console overlay
  }

  // Validate response using schema
  const validationResult = checkoutResponseSchema.safeParse(rawData);
  if (!validationResult.success) {
    console.error("Invalid checkout response:", validationResult.error);
    throw new Error("Invalid response from server");
  }

  const data = validationResult.data;

  // handleUnifiedCheckout is only invoked by the dev-only Mock Pay button (isMockPayment=true).
  // Real payments go through the RazorpayCheckout component.
  if (data.success && (data.skipPayment || isMockPayment)) {
    handleCheckoutSuccess(data, data.skipPayment, isMockPayment);
  } else if (!data.success) {
    handleApiError({ error: data.error, errorType: data.errorType });
  }
}

// #1437 — WALLET/INVOICE/LICENSE org funding, zero-amount (credits) and mock
// payments all confirm synchronously server-side with a synthetic id and no
// gateway order/client secret. Opening Razorpay on that id 400s and
// shows a false "Payment Failed" alert over a booking that already
// succeeded, so every gateway component must check this before opening.
export function checkoutNeedsGateway(data: {
  skipPayment?: boolean;
  isZeroAmountPayment?: boolean;
  [key: string]: unknown;
}): boolean {
  return !(data.skipPayment || data.isZeroAmountPayment);
}

// Default success and error handlers for RazorpayCheckout component
export function createRazorpayCheckoutHandlers(
  toast: Notify,
  navigate?: (url: string) => void,
) {
  return {
    onPaymentSuccess: (response: {
      razorpay_order_id?: string;
      razorpay_payment_id?: string;
      message?: string;
    }) => {
      // Confirmation is webhook-driven, so the appointment may not exist yet;
      // checkout-success polls /api/checkout/verify, which drives the pipeline.
      //
      // `Payment.paymentIntent` IS the Razorpay order id (the verify route
      // keys on `order_` for its sync branch), so that is the id to hand over.
      if (response.razorpay_order_id) {
        const successUrl = checkoutSuccessPath(response.razorpay_order_id);
        if (navigate) navigate(successUrl);
        else window.location.href = successUrl;
        return;
      }
      // No order id = credits covered the whole price, so there is nothing to
      // verify and the booking is already confirmed.
      toast({
        title: "Booking confirmed",
        description:
          response.message ??
          "Your booking is confirmed. Redirecting to your dashboard...",
      });
      if (navigate) navigate("/dashboard");
      else window.location.href = "/dashboard";
    },
    onPaymentError: (error: CheckoutPaymentError) => {
      if (error.outcome === "unknown") {
        toast({ ...OUTCOME_UNKNOWN_TOAST });
        return;
      }
      // A refusal from /api/checkout carries our own errorType (and maybe a
      // rule code): surface its toast instead of the card-decline heuristics.
      const isKnown = (value?: string): value is string =>
        !!value && (Object.values(ErrorTypes) as string[]).includes(value);
      const bucket = isKnown(error.errorType)
        ? error.errorType
        : isKnown(error.code)
          ? error.code
          : null;
      if (bucket) {
        const { title, description } = getErrorToast(
          bucket,
          error.description ?? error.message,
          error.code,
        );
        toast({ title, description, variant: "destructive" });
        return;
      }
      const errorDescription =
        error.description || error.reason || "An unexpected error occurred";
      const userFriendlyMessage =
        errorDescription.includes("payment failed") ||
        errorDescription.includes("declined")
          ? "Your payment was declined by the bank. Please check your payment details or try a different payment method."
          : errorDescription.includes("cancelled") ||
              errorDescription.includes("canceled")
            ? "Payment was cancelled. You can try again when you're ready."
            : errorDescription.includes("insufficient")
              ? "Insufficient funds in your account. Please use a different payment method."
              : errorDescription.includes("timeout") ||
                  errorDescription.includes("network")
                ? "Payment timed out due to a connection issue. Please check your internet and try again."
                : errorDescription.includes("invalid")
                  ? "Invalid payment details. Please check your information and try again."
                  : `${errorDescription.replace(/\.$/, "")}. Please try again or contact your bank for assistance.`;

      toast({
        title: "Payment Failed",
        description: userFriendlyMessage,
        variant: "destructive",
      });
    },
  };
}
