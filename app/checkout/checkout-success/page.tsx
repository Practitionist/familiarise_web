"use client";

import { useEffect, useState, Suspense } from "react";
import Link from "next/link";
import { useSearchParams, useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
  CheckoutDetailRow,
  CheckoutSection,
  CheckoutSplit,
  CheckoutStop,
} from "@/app/checkout/components/CheckoutSplit";
import { CheckoutResultSkeleton } from "@/app/checkout/CheckoutSkeletons";
import { CheckCircle, Clock } from "lucide-react";
import { reportPaymentsError } from "@/app/checkout/plans/utils";
import type { BookingState, MoneyState } from "@/app/api/checkout/verify/route";
import { useSession } from "@/lib/auth-client";
import { supportRequestsHref } from "@/lib/dashboard/account-href";
import { verifyResponseSchema } from "@/schemas/checkout-verify";
import { formatCurrencyAmount } from "@/utils/formatting";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone, zoneLabel } from "@/lib/time/viewer-zone";
import type { z, ZodError } from "zod";

type PaymentDetails = z.infer<typeof verifyResponseSchema>;

/**
 * What the verify poll settled on. The page is reached only after the gateway
 * reported a payment, so no answer is a failure: `confirming` is the ending
 * while the server has seen no capture.
 */
type VerifyPhase =
  "loading" | "confirmed" | "confirming" | "signedOut" | "cannotShow";

/**
 * What the page does with one status answer, and the only place that reads its status. A 401 asks
 * the buyer to sign in, a 403 or 404 means this account cannot read the order, a 2xx is read, and
 * every other answer (400 not captured yet, 429, 5xx) is waited out; none is a verdict on the charge.
 */
function pollStepFor(
  status: number,
): "read" | "signIn" | "cannotShow" | "wait" {
  if (status >= 200 && status < 300) return "read";
  if (status === 401) return "signIn";
  if (status === 403 || status === 404) return "cannotShow";
  return "wait";
}

// #1591 J1-P1-02 — six 1.5 s tries was nine seconds, and a cold instance can
// spend longer than that on the pipeline; back off to roughly a minute. The
// retry button restarts a short poll.
const RETRY_DELAYS_MS = [
  1500, 1500, 3000, 3000, 5000, 5000, 10000, 10000, 20000,
];
const RETRY_NOW_DELAYS_MS = [2000, 2000, 3000];
const DASHBOARD_BACK = { href: "/dashboard", label: "Your dashboard" };
const LINK = "inline-flex min-h-11 items-center font-medium hover:underline";

function OrderId({ id }: Readonly<{ id: string | null }>) {
  if (!id) return null;
  return (
    <span className="mt-2 block break-all font-mono text-xs">
      Order ID: {id}
    </span>
  );
}

const REFUND_MONEY_STATES = new Set<MoneyState>(["REFUND_PENDING", "REFUNDED"]);

/** The headline copy for a confirmed booking, by appointment type. */
const CONFIRMED_COPY: Partial<
  Record<string, { title: string; description: string; nextSteps: string }>
> = {
  CONSULTATION: {
    title: "Consultation Booking Confirmed!",
    description:
      "Your payment has been processed successfully and your consultation is confirmed.",
    nextSteps:
      "You'll receive a confirmation email with the session details and join link.",
  },
  TRIAL: {
    title: "Trial Session Confirmed!",
    description:
      "Your payment has been processed successfully and your trial session is confirmed.",
    nextSteps: "You can find the session and its join link on your dashboard.",
  },
  MENTORSHIP: {
    title: "Mentorship Activated!",
    description:
      "Your payment has been processed successfully and your mentorship is active.",
    nextSteps:
      "You'll receive a confirmation email with your session schedule.",
  },
  WEBINAR: {
    title: "Webinar Registration Complete!",
    description:
      "Your payment has been processed successfully. You're now registered for the webinar.",
    nextSteps:
      "You'll receive a confirmation email with the webinar join link and details.",
  },
  CLASS: {
    title: "Class Enrollment Complete!",
    description:
      "Your payment has been processed successfully. You're now enrolled in the class.",
    nextSteps:
      "You'll receive a confirmation email with class details and access information.",
  },
};

function CheckoutSuccessContent() {
  const [paymentDetails, setPaymentDetails] = useState<PaymentDetails | null>(
    null,
  );
  const [phase, setPhase] = useState<VerifyPhase>("loading");
  const [pollRun, setPollRun] = useState(0);
  const searchParams = useSearchParams();
  const router = useRouter();
  const { data: session } = useSession();
  const viewer = useViewerZone();

  const paymentIntent = searchParams.get("payment_intent");

  useEffect(() => {
    let cancelled = false;

    async function verifyPayment() {
      if (!paymentIntent) {
        console.error("Invalid payment session");
        router.push("/dashboard");
        return;
      }

      // The money may be captured before the booking lands, so the page polls (`sync=true` drives the
      // webhook's own idempotent pipeline) and, if the polls run out, says "still confirming", never "failed".
      const delays = pollRun === 0 ? RETRY_DELAYS_MS : RETRY_NOW_DELAYS_MS;
      const maxAttempts = delays.length + 1;
      let shapeError: ZodError | null = null;
      let lastFetchError: unknown = null;
      setPhase("loading");

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (cancelled) return;
        let waitMs = delays[attempt] ?? 0;
        try {
          const response = await fetch(
            `/api/checkout/verify?payment_intent=${encodeURIComponent(paymentIntent)}&sync=true`,
          );
          const step = pollStepFor(response.status);
          if (step === "signIn" || step === "cannotShow") {
            if (cancelled) return;
            setPhase(step === "signIn" ? "signedOut" : "cannotShow");
            return;
          }
          const data = await response.json();
          if (step === "wait") {
            // Honour a pause the answer names (a 429, the session lookup's 503); otherwise the back-off.
            const retryAfter = Number(
              data?.retryAfter ?? response.headers.get("Retry-After"),
            );
            if (Number.isFinite(retryAfter) && retryAfter > 0) {
              waitMs = Math.min(retryAfter * 1000, 30000);
            }
          } else {
            if (cancelled) return;
            const parsed = verifyResponseSchema.safeParse(data);
            if (parsed.success) {
              setPaymentDetails(parsed.data);
              // SUCCEEDED alone is not "confirmed": stop only once the route names the booking or a refund.
              if (
                parsed.data.bookingState ||
                (parsed.data.moneyState &&
                  REFUND_MONEY_STATES.has(parsed.data.moneyState))
              ) {
                setPhase("confirmed");
                return;
              }
              setPhase("confirming");
            } else {
              // An unreadable 200 is not a failed payment; keep polling and report once below.
              shapeError = parsed.error;
            }
          }
        } catch (error) {
          lastFetchError = lastFetchError ?? error;
          console.error("Payment verification error:", error);
        }

        if (attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }

      // Poll exhausted. The money is captured or still settling; the booking
      // just has not materialised yet. The stuck-webhook sweeper and
      // reconcile-orphaned-confirmations both re-drive it, so the page keeps
      // showing "confirming" — never "failed".
      if (cancelled) return;
      if (shapeError ?? lastFetchError) {
        reportPaymentsError(shapeError ?? lastFetchError);
      }
      setPhase("confirming");
    }

    verifyPayment();
    return () => {
      cancelled = true;
    };
  }, [paymentIntent, router, pollRun]);

  const pendingIcon = <Clock aria-hidden className="h-5 w-5 text-amber-600" />;
  const confirmedIcon = (
    <CheckCircle aria-hidden className="h-5 w-5 text-emerald-600" />
  );

  // #1586 P1-J07/J08 — headline and status follow the booking state the
  // verify route derived, never the appointment type alone.
  const getBookingStateMessage = (
    state: BookingState | undefined,
    money: MoneyState | undefined,
    late?: {
      refundReason?: "HOLD_EXPIRED";
      refundAmount?: number;
      currency?: string;
    },
  ) => {
    // A capture on a checkout that had already ended is refunded and never booked.
    if (
      late?.refundReason === "HOLD_EXPIRED" &&
      money &&
      REFUND_MONEY_STATES.has(money)
    ) {
      // Only an amount the server recorded is named; otherwise the sentence carries no figure.
      const paid =
        late.refundAmount !== undefined && late.currency
          ? `Your payment of ${formatCurrencyAmount(late.refundAmount, late.currency)}`
          : "Your payment";
      const isRefunded = money === "REFUNDED";
      return {
        title: isRefunded
          ? "Payment received and refunded"
          : "Payment received, refund started",
        description: `${paid} arrived after this checkout had ended, so nothing was booked. ${isRefunded ? "We have refunded it in full." : "We are refunding it in full automatically."} It usually reaches your account in 5 to 7 working days. You can book again.`,
        nextSteps: "",
        statusIcon: pendingIcon,
        statusText: isRefunded ? "Refunded" : "Refund pending",
      };
    }
    // The whole charge coming back means the booking is gone, whatever the
    // request row still says (the #827 loser, the amount mismatch).
    switch (
      money === "REFUND_PENDING" || money === "REFUNDED" ? money : state
    ) {
      case "REQUESTED":
        return {
          title: "Request sent — awaiting expert approval",
          description:
            "Your payment has been processed successfully. Your request is now with the expert.",
          nextSteps:
            "You'll receive an email notification once the expert approves your booking.",
          statusIcon: pendingIcon,
          statusText: "Pending Expert Approval",
        };
      case "AWAITING_ALLOCATION":
        return {
          title: "Paid — your sessions will be scheduled",
          description:
            "Your payment has been processed successfully. Your sessions have not been placed on the calendar yet.",
          nextSteps:
            "You'll receive an email as each session is scheduled; you can follow along from your dashboard.",
          statusIcon: pendingIcon,
          statusText: "Awaiting scheduling",
        };
      case "REFUND_PENDING":
        return {
          title: "Payment received but the slot was taken — refund on its way",
          description:
            "Someone else confirmed this time first, so your booking could not be placed. Your payment is being refunded in full.",
          nextSteps:
            "The refund lands on the original payment method; you'll get an email when it does. Pick another time whenever you're ready.",
          statusIcon: pendingIcon,
          statusText: "Refund pending",
        };
      case "REFUNDED":
        return {
          title: "Payment received but the slot was taken — refunded in full",
          description:
            "Someone else confirmed this time first, so your booking could not be placed. Your payment has already been returned.",
          nextSteps:
            "Wallet and credit refunds are back already; a card refund shows on your statement within a few days. Pick another time whenever you're ready.",
          statusIcon: pendingIcon,
          statusText: "Refunded",
        };
      default:
        return null;
    }
  };

  const getStatusMessage = (appointmentType: string) => {
    const confirmed = CONFIRMED_COPY[appointmentType];
    if (confirmed) {
      return {
        ...confirmed,
        statusIcon: confirmedIcon,
        statusText: "Confirmed",
      };
    }
    // Reached when the payment is settled but no appointment is linked
    // yet. Saying "Confirmed" here would be a lie the buyer acts on — they
    // would close the tab and expect a session that does not exist. Say
    // what is actually true: we have the money, the booking is landing.
    return {
      title: "Payment received",
      description:
        "We have your payment. Your booking is being confirmed — this usually takes a few seconds.",
      nextSteps:
        "You'll get a confirmation email as soon as it's done. If you don't see it within a few minutes, contact support with your payment reference and we'll finish it manually — your payment is safe either way.",
      statusIcon: pendingIcon,
      statusText: "Confirming your booking",
    };
  };

  if (phase === "loading") {
    return <CheckoutResultSkeleton />;
  }

  if (phase === "cannotShow") {
    return (
      <CheckoutStop
        back={DASHBOARD_BACK}
        title="We could not show this payment here"
        message={
          <>
            This payment is not on the account you are signed in with, or we
            could not find it. If your bank took money for it, it is either
            booked or refunded automatically; your dashboard shows which.
            <OrderId id={paymentIntent} />
          </>
        }
        actions={
          <Button asChild className="min-h-11">
            <Link href="/dashboard">Go to Dashboard</Link>
          </Button>
        }
      />
    );
  }

  if (phase === "signedOut") {
    const backHere = `/checkout/checkout-success?payment_intent=${encodeURIComponent(paymentIntent ?? "")}`;
    return (
      <CheckoutStop
        back={DASHBOARD_BACK}
        title="Sign in to see this payment"
        message={
          <>
            Your session ended before we could show this payment. Sign in again
            to see where it stands. If your bank took the money, it is either
            booked or refunded automatically.
            <OrderId id={paymentIntent} />
          </>
        }
        actions={
          <Button asChild className="min-h-11">
            <Link
              href={`/auth/signin?callbackUrl=${encodeURIComponent(backHere)}`}
            >
              Sign in
            </Link>
          </Button>
        }
      />
    );
  }

  if (!paymentDetails) {
    // The poll ran out while the payment was still PENDING. Nothing has gone
    // wrong: the bank confirms, the webhook lands, the receipt is emailed.
    return (
      <CheckoutStop
        back={DASHBOARD_BACK}
        title="Still confirming your payment"
        message={
          <span data-testid="checkout-still-confirming">
            We&apos;ll email you the receipt as soon as the bank confirms.
            There&apos;s nothing more you need to do.
            <OrderId id={paymentIntent} />
          </span>
        }
        actions={
          <>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => setPollRun((run) => run + 1)}
            >
              Retry now
            </Button>
            <Button
              className="min-h-11"
              onClick={() => router.push("/dashboard")}
            >
              Go to Dashboard
            </Button>
          </>
        }
      />
    );
  }

  const statusInfo =
    getBookingStateMessage(
      paymentDetails.bookingState,
      paymentDetails.moneyState,
      paymentDetails,
    ) ??
    getStatusMessage(
      paymentDetails.bookingState === "CONFIRMED"
        ? paymentDetails.appointmentType
        : "UNKNOWN",
    );

  const learnerProfileId = session?.user?.learnerProfileId;
  const paymentDetailHref =
    learnerProfileId && paymentDetails.paymentId
      ? `/dashboard/learner/${learnerProfileId}/payments/${encodeURIComponent(paymentDetails.paymentId)}`
      : null;
  const supportHref =
    (session?.user && supportRequestsHref(session.user)) ?? "/support";

  const startsAt = paymentDetails.startsAt;

  return (
    <CheckoutSplit
      back={DASHBOARD_BACK}
      aside={
        <div className="m-6 grid content-start gap-4 rounded-xl border border-border bg-card p-6 shadow-sm lg:m-0">
          <h2 className="font-semibold">What next</h2>
          {statusInfo.nextSteps && (
            <p className="text-sm text-muted-foreground">
              {statusInfo.nextSteps}
            </p>
          )}
          <Button
            className="min-h-11"
            onClick={() => router.push("/dashboard")}
          >
            Go to Dashboard
          </Button>
          {paymentDetails.calendar && (
            <div className="border-t border-border pt-4">
              <p className="text-sm font-semibold">Add to your calendar</p>
              <div className="flex flex-wrap gap-x-6 text-sm">
                <a
                  href={paymentDetails.calendar.googleUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={LINK}
                >
                  Google Calendar
                </a>
                <a href={paymentDetails.calendar.icsUrl} className={LINK}>
                  Apple, Outlook and others (.ics)
                </a>
              </div>
            </div>
          )}
          <p className="text-sm text-muted-foreground">
            Need help?{" "}
            <Link
              href={supportHref}
              className="font-medium text-foreground underline underline-offset-4"
            >
              Contact our support team
            </Link>
          </p>
        </div>
      }
    >
      <CheckoutSection>
        <h1 className="text-xl font-semibold">{statusInfo.title}</h1>
        <p className="max-w-prose text-muted-foreground">
          {statusInfo.description}
        </p>
      </CheckoutSection>
      {paymentDetails.title && startsAt && (
        <CheckoutSection title="Booking details" label="Booking details">
          <CheckoutDetailRow label="Booked">
            {paymentDetails.title}
          </CheckoutDetailRow>
          <CheckoutDetailRow label="Date">
            {formatInViewerZone(startsAt, viewer.zone, "EEEE, d MMMM yyyy")}
          </CheckoutDetailRow>
          <CheckoutDetailRow label="Starts at">
            {formatInViewerZone(startsAt, viewer.zone, "h:mm a")}{" "}
            {zoneLabel(new Date(startsAt), viewer.zone)}
          </CheckoutDetailRow>
        </CheckoutSection>
      )}
      <CheckoutSection title="Payment" label="Payment">
        <CheckoutDetailRow label="Status">
          <span className="inline-flex items-center gap-2">
            {statusInfo.statusIcon}
            {statusInfo.statusText}
          </span>
        </CheckoutDetailRow>
        {paymentIntent && (
          <div className="break-all font-mono text-sm text-muted-foreground">
            Order ID: {paymentIntent}
          </div>
        )}
        {paymentDetailHref && (
          <Link
            href={paymentDetailHref}
            className={`${LINK} justify-self-start`}
          >
            View payment details
          </Link>
        )}
      </CheckoutSection>
    </CheckoutSplit>
  );
}

export default function CheckoutSuccessPage() {
  return (
    <Suspense fallback={<CheckoutResultSkeleton />}>
      <CheckoutSuccessContent />
    </Suspense>
  );
}
