"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  CheckoutDetailRow,
  CheckoutSection,
  CheckoutSplit,
  CheckoutStop,
  PayBar,
  PayCard,
  PaymentMethodLine,
  PriceRow,
  PriceTotal,
} from "@/app/checkout/components/CheckoutSplit";
import { apiErrorSchema, errorMessageFromBody } from "@/lib/fetch-helpers";
import { payPagePath } from "@/lib/payments/pay-link-href";
import { RequestAgainButton } from "@/components/booking/RequestAgainButton";
import type { PendingCheckout } from "@/lib/data/pending-checkout";
import { formatCurrencyAmount } from "@/utils/formatting";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

// The expiry sweep may lag the hold's clock; re-ask the server a bounded number of times.
const STATUS_CHECK_INTERVAL_MS = 15_000;
const MAX_STATUS_CHECKS = 8;
const ALREADY_PAID_NOTICE =
  "Your payment for this booking has already gone through, so it was not cancelled.";

function remainingLabel(msLeft: number): string {
  const totalSeconds = Math.max(0, Math.floor(msLeft / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

export function PendingCheckoutClient({
  pending,
}: Readonly<{ pending: PendingCheckout }>) {
  const router = useRouter();
  const expiresAtMs = pending.expiresAt
    ? new Date(pending.expiresAt).getTime()
    : null;
  const [now, setNow] = useState<number | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);

  const money = (paise: number) =>
    formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);
  const lapsed = pending.status === "EXPIRED" || pending.status === "FAILED";

  useEffect(() => {
    if (lapsed) return;
    const initial = Date.now();
    setNow(initial);
    if (expiresAtMs === null || initial >= expiresAtMs) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= expiresAtMs) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [lapsed, expiresAtMs]);
  // The timer only says the window ended; the server decides what happened.
  const checking =
    !lapsed && expiresAtMs !== null && now !== null && now >= expiresAtMs;
  const checksExhausted = checks >= MAX_STATUS_CHECKS;
  useEffect(() => {
    if (!checking || checksExhausted) return;
    const timer = setTimeout(
      () => {
        router.refresh();
        setChecks((n) => n + 1);
      },
      checks === 0 ? 0 : STATUS_CHECK_INTERVAL_MS,
    );
    return () => clearTimeout(timer);
  }, [checking, checks, checksExhausted, router]);

  // A payment finished in another tab or app shows up when the buyer returns.
  useEffect(() => {
    if (lapsed) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [lapsed, router]);

  const detailsHref = pending.learnerProfileId
    ? `/dashboard/learner/${pending.learnerProfileId}/payments`
    : "/dashboard";

  async function cancelBooking() {
    if (!pending.appointmentId) return;
    setCancelling(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/bookings/${pending.appointmentId}/abandon`,
        { method: "POST" },
      );
      const body: unknown = response.ok
        ? null
        : await response.json().catch(() => null);
      const parsed = apiErrorSchema.safeParse(body);
      const code = parsed.success ? parsed.data.code : undefined;
      // ALREADY_PAID is also a 409: the booking is live, so it must not read as cancelled.
      if (code === "ALREADY_PAID") {
        setError(ALREADY_PAID_NOTICE);
        router.refresh();
        return;
      }
      if (response.ok || response.status === 409) {
        router.push(detailsHref);
        router.refresh();
        return;
      }
      setError(
        errorMessageFromBody(body, "Could not cancel the booking. Try again."),
      );
    } catch {
      setError("Could not cancel the booking. Try again.");
    } finally {
      setCancelling(false);
    }
  }

  const back = { href: detailsHref, label: "Your payments" };

  if (checking) {
    return (
      <CheckoutStop
        back={back}
        title="Checking your payment"
        message={
          <>
            The payment window for {pending.planTitle} has ended.{" "}
            {checksExhausted
              ? "If you paid, your payments page will show it once it settles. If you did not, the hold is released shortly and nothing is charged."
              : "We are checking whether a payment came through, and this page rechecks by itself for about two minutes. If you paid, the booking appears under Appointments."}
          </>
        }
        actions={
          <Button asChild variant="outline" className="min-h-11">
            <Link href={detailsHref}>Go to your payments</Link>
          </Button>
        }
      />
    );
  }

  if (lapsed) {
    const failed = pending.status === "FAILED";
    return (
      <CheckoutStop
        back={back}
        title={failed ? "Payment did not go through" : "Payment window closed"}
        message={
          <>
            {failed
              ? `The payment for ${pending.planTitle} did not go through, and you have not been charged for it.`
              : `The payment window for ${pending.planTitle} has closed, so the hold on your booking was released.`}{" "}
            You can book again whenever you are ready.
          </>
        }
        actions={
          <RequestAgainButton
            appointmentId={pending.appointmentId}
            href="/explore"
            payments={[
              { paymentStatus: pending.status, expiresAt: pending.expiresAt },
            ]}
            variant="default"
            size="default"
            className="min-h-11 w-full"
          >
            Book again
          </RequestAgainButton>
        }
      />
    );
  }

  return (
    <CheckoutSplit
      back={back}
      aside={
        <PayCard
          label="Price"
          footer={
            <>
              <PaymentMethodLine />
              <PayBar total={money(pending.totalPaise)}>
                <Button asChild className="min-h-12 w-full">
                  <Link href={payPagePath(pending.paymentId)}>
                    Complete payment
                  </Link>
                </Button>
              </PayBar>
            </>
          }
        >
          <h2 className="font-semibold">Price</h2>
          <div className="grid gap-2">
            <PriceRow label="Price">{money(pending.basePaise)}</PriceRow>
            {pending.discountPaise > 0 && (
              <PriceRow
                label={
                  pending.discountCode
                    ? `Discount (${pending.discountCode})`
                    : "Discount"
                }
                className="text-emerald-800"
              >
                −{money(pending.discountPaise)}
              </PriceRow>
            )}
            {pending.taxPaise > 0 && (
              <PriceRow label="GST">{money(pending.taxPaise)}</PriceRow>
            )}
            {pending.creditsPaise > 0 && (
              <PriceRow label="Credits" className="text-emerald-800">
                −{money(pending.creditsPaise)}
              </PriceRow>
            )}
          </div>
          <PriceTotal>{money(pending.totalPaise)}</PriceTotal>
          {pending.currentTotalPaise !== null &&
            pending.currentTotalPaise !== pending.totalPaise && (
              <PriceRow label="Current total" className="font-semibold">
                {money(pending.currentTotalPaise)}
              </PriceRow>
            )}
          {pending.quoteStaleReason !== null && (
            <p className="text-sm text-muted-foreground">
              {pending.quoteStaleReason === "COUPON_EXHAUSTED" &&
                (pending.currentTotalPaise !== null &&
                pending.currentTotalPaise !== pending.totalPaise
                  ? "Your coupon ran out of uses — active holds honor Total, while re-quoted checkouts apply Current total."
                  : "Your coupon ran out of uses — active holds honor Total; a re-quoted checkout will be priced without it.")}
              {pending.quoteStaleReason === "COUPON_INVALID" &&
                (pending.currentTotalPaise !== null &&
                pending.currentTotalPaise !== pending.totalPaise
                  ? "Your coupon is no longer valid — active holds honor Total, while re-quoted checkouts apply Current total."
                  : "Your coupon is no longer valid — active holds honor Total; a re-quoted checkout will be priced without it.")}
              {pending.quoteStaleReason === "CREDITS_SHORT" &&
                "Your credit balance changed — active holds honor Total, while re-quoted checkouts reflect remaining credits."}
              {pending.quoteStaleReason === "TAX_CHANGED" &&
                "Applicable tax changed — active holds honor Total, while re-quoted checkouts apply Current total."}
            </p>
          )}
        </PayCard>
      }
    >
      <CheckoutSection>
        <h1 className="text-xl font-semibold">Finish paying</h1>
        <CheckoutDetailRow label="You are paying for">
          {pending.planTitle}
        </CheckoutDetailRow>
        {expiresAtMs !== null && now !== null && (
          <CheckoutDetailRow label="Your hold expires in">
            <span className="text-lg font-semibold tabular-nums">
              {remainingLabel(expiresAtMs - now)}
            </span>
          </CheckoutDetailRow>
        )}
      </CheckoutSection>
      {pending.appointmentId && (
        <CheckoutSection title="Changed your mind?">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <Button
            variant="outline"
            className="min-h-11 justify-self-start"
            disabled={cancelling}
            onClick={cancelBooking}
          >
            {cancelling ? "Cancelling…" : "Cancel"}
          </Button>
        </CheckoutSection>
      )}
    </CheckoutSplit>
  );
}
