"use client";

import * as Sentry from "@sentry/nextjs";
import { Button } from "@/components/ui/button";
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { loadScript } from "../plans/utils";
import { CheckoutInput } from "@/schemas/checkout";
import { useRef, useState, type ReactNode } from "react";
import {
  buildCheckoutOptions,
  holdTimeoutSeconds,
} from "@/lib/payments/client/checkout-options";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone, type ViewerZone } from "@/lib/time/viewer-zone";
import { useCheckoutFlags } from "./CheckoutFlags";
import type { CheckoutProblem } from "./use-checkout-problem";
import {
  busyRetryToast,
  checkoutNeedsGateway,
  fetchCheckoutWithBusyRetry,
  useCheckoutAttemptKey,
  reportPaymentsError,
  type CheckoutPaymentError,
} from "@/app/checkout/plans/utils";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import {
  ApiResponseError,
  isOutcomeUnknown,
  OUTCOME_UNKNOWN_MESSAGE,
  requireJsonResponse,
} from "@/lib/fetch-helpers";
import { z } from "zod";

/** The coarse bucket a checkout refusal carries beside its `code`. */
const refusalTypeSchema = z.object({ errorType: z.string().optional() });

/** The fields of a 2xx checkout answer this button reads. */
const checkoutAnswerSchema = z.object({
  success: z.boolean(),
  error: z.string().nullish(),
  code: z.string().nullish(),
  errorType: z.string().nullish(),
  message: z.string().nullish(),
  skipPayment: z.boolean().nullish(),
  isZeroAmountPayment: z.boolean().nullish(),
  paymentId: z.string().nullish(),
  amount: z.number().nullish(),
  currency: z.string().nullish(),
  holdExpiresAt: z.string().nullish(),
  paymentIntent: z
    .object({
      id: z.string(),
      amount: z.number().nullish(),
      currency: z.string().nullish(),
      customerId: z.string().nullish(),
      status: z.string().nullish(),
    })
    .nullish(),
});

interface RazorpayPaymentResponse {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

/** The gateway's `payment.failed` error. */
interface RazorpayPaymentError {
  description?: string;
  code?: string;
  reason?: string;
  metadata?: { payment_id?: string; order_id?: string };
}

interface RazorpayFailedResponse {
  error: RazorpayPaymentError;
}

interface RazorpayOptions {
  key: string | undefined;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  handler: (response: RazorpayPaymentResponse) => void;
  prefill?: {
    name?: string;
    email?: string;
    contact?: string;
  };
  theme?: {
    color: string;
  };
  /**
   * Closing the gateway sheet fires neither `handler` nor `payment.failed`, so
   * without this the page sat on "Processing..." forever with no way back.
   */
  modal?: {
    ondismiss?: () => void;
  };
}

interface RazorpayInstance {
  on: (
    event: string,
    handler: (response: RazorpayFailedResponse) => void,
  ) => void;
  open: () => void;
}

declare global {
  interface Window {
    Razorpay: new (options: RazorpayOptions) => RazorpayInstance;
  }
}

/**
 * #1775 P-1 — an order minted elsewhere (an approval or trial pay-link). The
 * component opens it as-is and never calls `POST /api/checkout`.
 */
export interface ExistingRazorpayOrder {
  orderId: string;
  paymentId: string;
  amount: number;
  currency: string;
  /** #1861 L1 — the pay window's end (ISO); the sheet times out before it. */
  holdExpiresAt?: string | null;
  /** Gateway order state; EXPIRED refuses to open like a lapsed hold. */
  status?: string;
}

type RazorpayCheckoutSource =
  | { checkoutData: CheckoutInput; existingOrder?: never }
  | { existingOrder: ExistingRazorpayOrder; checkoutData?: never };

type RazorpayCheckoutProps = RazorpayCheckoutSource & {
  onPaymentSuccess: (
    response: RazorpayPaymentResponse | { message: string },
  ) => void;
  onPaymentError: (error: CheckoutPaymentError) => void;
  disabled?: boolean;
  userName?: string;
  userEmail?: string;
  userPhone?: string;
  description?: string;
  /**
   * Ran on the click, before anything is charged; returning false aborts.
   *
   * A page gating a finite resource — event seats — can only re-check it here.
   * `disabled` reflects the last render, and a webinar can fill while the tab
   * sits open, so without this the buyer pays into a rejection.
   */
  onBeforeCheckout?: () => Promise<boolean>;
  /** The idle button text; a free order reads "Confirm booking". */
  label?: ReactNode;
  className?: string;
  /** Shows why a press did not pay in place of a toast. */
  onProblem?: (problem: CheckoutProblem) => void;
  /**
   * Set where the page showed the order free: an answer that needs payment
   * comes here instead of opening the sheet, so the buyer sees the price first.
   */
  onPaidWhenFree?: (order: { amount: number; currency: string }) => void;
};

interface GatewayOrder {
  id: string;
  /** The checkout's own Payment row; its hold can be released on dismiss. */
  paymentId?: string;
  amount: number;
  currency: string;
  customerId?: string;
  holdExpiresAt?: string | null;
  /** Mirrors the gateway order state; EXPIRED refuses to open. */
  status?: string;
}

/** What closing the payment window leaves the buyer with, from the order's own hold. */
function heldAfterClosing(
  holdExpiresAt: string | null | undefined,
  viewer: ViewerZone,
): string {
  const closed = "You closed the payment window before finishing.";
  const secondsToPay = holdTimeoutSeconds(holdExpiresAt);
  if (!holdExpiresAt || secondsToPay === undefined) {
    return `${closed} Your booking is held for a short time, so try again soon.`;
  }
  if (secondsToPay === 0) {
    return `${closed} The hold on your booking has run out, so choose it again to continue.`;
  }
  // A pay link stays open for hours or days, so its day matters.
  const pattern =
    secondsToPay > 12 * 3_600 ? "d MMM, h:mm a zzz" : "h:mm a zzz";
  return `${closed} Your booking is held until ${formatInViewerZone(holdExpiresAt, viewer.zone, pattern)}. You can try again before then.`;
}

export default function RazorpayCheckout({
  checkoutData,
  existingOrder,
  onPaymentSuccess,
  onPaymentError,
  disabled,
  userName,
  userEmail,
  userPhone,
  description,
  onBeforeCheckout,
  label = "Pay with Razorpay",
  className,
  onProblem,
  onPaidWhenFree,
}: RazorpayCheckoutProps) {
  const { toast } = useToast();
  const { emiEnabled } = useCheckoutFlags();
  const viewer = useViewerZone();
  const [isProcessing, setIsProcessing] = useState(false);
  // Synchronous re-entry guard: state updates land a render later than a second click.
  const inFlight = useRef(false);
  const attemptKey = useCheckoutAttemptKey();

  /** Why nothing was paid: in the page when it has a place for it, else a toast. */
  const tell = (
    title: string,
    description: string,
    options: {
      failed?: boolean;
      action?: { label: string; altText: string; run: () => void };
    } = {},
  ) => {
    const { failed, action } = options;
    if (onProblem) {
      onProblem({
        title,
        description,
        tone: failed ? "bad" : "warn",
        ...(action ? { action: { label: action.label, run: action.run } } : {}),
      });
      return;
    }
    toast({
      title,
      description,
      ...(failed ? { variant: "destructive" as const } : {}),
      ...(action
        ? {
            action: (
              <ToastAction altText={action.altText} onClick={action.run}>
                {action.label}
              </ToastAction>
            ),
          }
        : {}),
    });
  };

  const handleCheckout = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    // Busy from the click, so a slow pre-check never reads as an ignored press.
    setIsProcessing(true);
    // While the gateway sheet is up it owns the button; only its own exits
    // (dismiss, failure, verified success) may re-enable it.
    let gatewayOpened = false;
    try {
      if (onBeforeCheckout && !(await onBeforeCheckout())) return;
      const order = existingOrder
        ? {
            id: existingOrder.orderId,
            amount: existingOrder.amount,
            currency: existingOrder.currency,
            holdExpiresAt: existingOrder.holdExpiresAt,
            status: existingOrder.status,
          }
        : await createOrder();
      if (!order) return;
      if (onPaidWhenFree) {
        onPaidWhenFree({ amount: order.amount, currency: order.currency });
        return;
      }
      gatewayOpened = await openGateway(order);
    } catch (error) {
      // An abort is the page's own doing (a navigation or unmount), so nothing is shown.
      if (error instanceof Error && error.name === "AbortError") return;
      reportPaymentsError(error);
      onPaymentError({
        description:
          error instanceof Error
            ? error.message
            : "An unexpected error occurred",
      });
    } finally {
      if (!gatewayOpened) setIsProcessing(false);
      inFlight.current = false;
    }
  };

  /** Mints the order through checkout; null when it answered without one. */
  const createOrder = async (): Promise<GatewayOrder | null> => {
    // B5 — a structured BUSY 409 (event mutex held / same account on
    // another device) auto-retries ONCE after the server-advised pause
    // instead of dead-ending; the stable idempotency key keeps the retry
    // dedupe-safe.
    if (!checkoutData) return null;
    let response: Response;
    try {
      response = await fetchCheckoutWithBusyRetry(
        () =>
          fetchWithIdentity("/api/checkout", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...checkoutData,
              clientIdempotencyKey: attemptKey(checkoutData),
            }),
          }),
        (waitSeconds, errorType) =>
          toast(busyRetryToast(waitSeconds, errorType)),
      );
    } catch (noAnswer) {
      // The request may have reached the route and committed; the same key's retry resumes it.
      if (!isOutcomeUnknown(noAnswer)) throw noAnswer;
      onPaymentError({
        outcome: "unknown",
        description: OUTCOME_UNKNOWN_MESSAGE,
      });
      return null;
    }

    // Every answer is read once: a refusal, a cut or unreadable body, or the checkout's own answer.
    const answer = await requireJsonResponse(
      response,
      "Payment request failed",
    ).then(
      (body: unknown) => ({ body }),
      (error: unknown) => ({ error }),
    );
    const unknownOutcome = () => {
      onPaymentError({
        outcome: "unknown",
        description: OUTCOME_UNKNOWN_MESSAGE,
      });
      return null;
    };

    if ("error" in answer) {
      const refusal = answer.error;
      if (!(refusal instanceof ApiResponseError)) throw refusal;
      // An edge 504 page or a cut body may land after the booking committed; the same key's retry resumes it.
      if (isOutcomeUnknown(refusal)) return unknownOutcome();
      const refused = refusalTypeSchema.safeParse(refusal.body);
      const errorType = refused.success ? refused.data.errorType : undefined;
      // That attempt is over (released, failed or past its gateway deadline); the next press starts a new one.
      if (
        errorType === "IDEMPOTENT_REPLAY_TERMINAL" ||
        errorType === "CHECKOUT_HOLD_EXPIRED"
      ) {
        attemptKey.forget();
      }
      onPaymentError({
        description: refusal.message,
        // #1583 E-P1-03 — the route's TYPED refusal when it sent one
        // (SLOT_TOO_SOON / SLOT_NOT_ON_GRID), else the coarse errorType. The
        // typed one has to win or the lead-time refusal is titled with the
        // availability bucket, and a buyer who dawdled on the pay page is told
        // the listing went away when only their chosen minute did.
        code: refusal.code || errorType,
        errorType,
        body: refusal.body,
      });
      return null;
    }

    // A 2xx that is not the checkout's answer may still have committed.
    const parsed = checkoutAnswerSchema.safeParse(answer.body);
    if (!parsed.success) return unknownOutcome();
    const data = parsed.data;

    if (!data.success) {
      onPaymentError({
        description: data.error || "Payment initialization failed",
        code: data.code || data.errorType || undefined,
        errorType: data.errorType ?? undefined,
      });
      return null;
    }

    // #1437 — WALLET/INVOICE/LICENSE org funding and zero-amount/mock
    // payments confirm synchronously; the response carries no gateway
    // order, so open() must never run for them.
    if (
      !checkoutNeedsGateway({
        skipPayment: data.skipPayment ?? undefined,
        isZeroAmountPayment: data.isZeroAmountPayment ?? undefined,
      })
    ) {
      onPaymentSuccess({
        message:
          data.message ||
          "Your booking is confirmed. Redirecting to your dashboard...",
      });
      return null;
    }

    // A resumed or replayed order carries its amount and currency at the top level.
    const amount = data.paymentIntent?.amount ?? data.amount;
    const currency = data.paymentIntent?.currency ?? data.currency;
    if (
      !data.paymentIntent ||
      amount === undefined ||
      amount === null ||
      !currency
    ) {
      return unknownOutcome();
    }
    return {
      id: data.paymentIntent.id,
      paymentId: data.paymentId ?? undefined,
      amount,
      currency,
      // #1771 row 1 — the server echoes a Customer only while saved cards are on.
      customerId: data.paymentIntent.customerId ?? undefined,
      holdExpiresAt: data.holdExpiresAt,
      status: data.paymentIntent.status ?? undefined,
    };
  };

  /** Releases this checkout's hold (payment, seat or time) at the buyer's request. */
  const cancelHeldCheckout = async (paymentId: string) => {
    const couldNotCancel = () =>
      tell(
        "Couldn't cancel the checkout",
        "Your hold ends on its own in a few minutes; nothing is charged unless you pay.",
        { failed: true },
      );
    try {
      const response = await fetch(
        `/api/checkout/pending/${encodeURIComponent(paymentId)}`,
        { method: "DELETE" },
      );
      // Only a confirmed release ends the attempt; any other answer keeps the key, so the next press replays the hold.
      if (!response.ok) {
        couldNotCancel();
        return;
      }
      attemptKey.forget();
      tell(
        "Checkout cancelled",
        "Nothing was charged, and the hold is released.",
      );
    } catch (error) {
      reportPaymentsError(error);
      couldNotCancel();
    }
  };

  /** Opens the Razorpay sheet on an order; false when it could not open. */
  const openGateway = async (order: GatewayOrder): Promise<boolean> => {
    if (!process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID) {
      tell(
        "Payment System Configuration Error",
        "The Razorpay payment system is not properly configured on this website. This is a technical issue on our end. Please contact support for assistance, or try a different payment method.",
        { failed: true },
      );
      return false;
    }

    // #1861 L1 — a hold with under two minutes left cannot be paid in time;
    // opening Checkout would only take a payment the hold no longer covers.
    // A stale EXPIRED order refuses the same way.
    if (
      holdTimeoutSeconds(order.holdExpiresAt) === 0 ||
      order.status === "EXPIRED"
    ) {
      tell(
        "Your reserved time has run out",
        "This time is no longer held for you. Please choose the time again to continue.",
        { failed: true },
      );
      return false;
    }

    // #1396 — the hold already exists server-side; a CDN failure here is
    // the same state a buyer produces by closing the modal, so leave it
    // to the abandoned-payments sweep instead of cancelling client-side.
    // #1414 — loadScript REJECTS on script.onerror, so `!isLoaded` alone
    // never saw a blocked or failed CDN load; it fell through to the outer
    // catch and the buyer got the generic message instead of this one.
    let isLoaded = false;
    try {
      isLoaded = await loadScript(
        "https://checkout.razorpay.com/v1/checkout.js",
      );
    } catch (scriptError) {
      reportPaymentsError(scriptError);
    }

    if (!isLoaded) {
      tell(
        "Payment System Not Loading",
        "The Razorpay payment system couldn't load. This may be due to a slow connection or ad blocker. Please check your internet connection, disable any ad blockers, and try again.",
        { failed: true },
      );
      return false;
    }

    const options = buildCheckoutOptions({
      keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
      amount: order.amount,
      currency: order.currency,
      name: "Familiarise",
      description: description || "Service Payment",
      orderId: order.id,
      customerId: order.customerId,
      // #1780 row 1 — ENABLE_CHECKOUT_EMI off hides Razorpay's EMI block.
      hideEmi: !emiEnabled,
      // #1861 L1 — the sheet closes before the slot hold lapses.
      holdExpiresAt: order.holdExpiresAt,
      handler: async function (response: RazorpayPaymentResponse) {
        // The gateway reported a payment, so every confirm answer goes on to the success page,
        // which reads the order's state from the server; the webhook confirms what this call did not.
        try {
          const verifyRes = await fetch("/api/checkout/verify-signature", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            }),
          });
          if (!verifyRes.ok) {
            console.error(
              "Payment signature verification answered",
              verifyRes.status,
            );
          }
        } catch (verifyErr) {
          // Network failure — don't block; webhook is the ultimate authority
          Sentry.captureException(
            verifyErr instanceof Error
              ? verifyErr
              : new Error(String(verifyErr)),
            { tags: { subsystem: "payments" } },
          );
          console.error("Signature verification request failed:", verifyErr);
        }
        onPaymentSuccess(response);
      },
      prefill:
        userName || userEmail || userPhone
          ? {
              ...(userName && { name: userName }),
              ...(userEmail && { email: userEmail }),
              ...(userPhone && { contact: userPhone }),
            }
          : undefined,
      theme: {
        color: "#2563EB", // Familiarise brand blue
      },
      onDismiss: () => {
        setIsProcessing(false);
        const { paymentId } = order;
        tell(
          "Payment not completed",
          heldAfterClosing(order.holdExpiresAt, viewer),
          // Releasing the hold frees the time or seat for someone else now.
          paymentId
            ? {
                action: {
                  label: "Cancel checkout",
                  altText: "Cancel this checkout and release the hold",
                  run: () => void cancelHeldCheckout(paymentId),
                },
              }
            : {},
        );
      },
    });

    const rzp = new window.Razorpay(options);
    rzp.on("payment.failed", function (response: RazorpayFailedResponse) {
      setIsProcessing(false);
      onPaymentError({ ...response.error, fromGateway: true });
    });
    rzp.open();
    return true;
  };

  return (
    <Button
      onClick={handleCheckout}
      disabled={isProcessing || disabled}
      className={className}
    >
      {isProcessing ? "Processing..." : label}
    </Button>
  );
}
