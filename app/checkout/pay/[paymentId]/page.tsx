import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { Button } from "@/components/ui/button";
import {
  CheckoutDetailRow,
  CheckoutSection,
  CheckoutStop,
  PriceRow,
  PriceTotal,
} from "@/app/checkout/components/CheckoutSplit";
import { getSession } from "@/lib/auth-server";
import { resolvePayPage } from "@/lib/payments/pay-page";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { formatCurrencyAmount } from "@/utils/formatting";

import { PayExistingOrder } from "./PayExistingOrder";

/**
 * The pay page for an order that already exists: an approval pay link, a paid
 * trial, or a webinar or class seat whose payment is not finished.
 */

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Complete your payment | Familiarise",
  robots: { index: false, follow: false },
};

export default async function PayExistingOrderPage({
  params,
}: Readonly<{
  params: Promise<{ paymentId: string }>;
}>) {
  const { paymentId } = await params;
  const session = await getSession();
  if (!session?.user?.id) notFound();

  const state = await resolvePayPage(paymentId, session.user.id);
  if (state.kind === "not_found") notFound();
  if (state.kind === "paid" || state.kind === "redirect") redirect(state.href);

  const back = { href: "/dashboard", label: "Your dashboard" };
  if (state.kind !== "open") {
    return (
      <CheckoutStop
        back={back}
        title="Payment unavailable"
        message={state.message}
        actions={
          <>
            {state.pickHref && (
              <Button asChild className="min-h-11">
                <Link href={state.pickHref}>Pick another time</Link>
              </Button>
            )}
            <Button
              asChild
              variant={state.pickHref ? "outline" : "default"}
              className="min-h-11"
            >
              <Link href={state.doneHref}>
                {state.doneLabel ?? "Go to your booking"}
              </Link>
            </Button>
          </>
        }
      />
    );
  }

  const { summary } = state;
  const { zone } = await getViewerZone();
  const money = (paise: number) =>
    formatCurrencyAmount(paise, summary.currency);

  return (
    <PayExistingOrder
      order={{
        ...state.order,
        holdExpiresAt: summary.payBy?.toISOString() ?? null,
      }}
      description={summary.title}
      needsBuyerState={state.needsBuyerState}
      taxContext={state.taxContext}
      back={back}
      details={
        <CheckoutSection>
          <h1 className="text-xl font-semibold">Complete your payment</h1>
          <CheckoutDetailRow label="You are paying for">
            {summary.title}
          </CheckoutDetailRow>
          {summary.planStart && (
            <CheckoutDetailRow label="Starts">
              {formatInViewerZone(
                summary.planStart.at,
                summary.planStart.zone,
                "d MMMM yyyy",
              )}
            </CheckoutDetailRow>
          )}
          {summary.payBy && (
            <CheckoutDetailRow
              label={
                summary.isSeat
                  ? "Your seat is held until"
                  : "This payment link is open until"
              }
            >
              {formatInViewerZone(summary.payBy, zone, "d MMM, h:mm a zzz")}
            </CheckoutDetailRow>
          )}
        </CheckoutSection>
      }
      priceRows={
        <>
          <h2 className="font-semibold">Price</h2>
          <div className="grid gap-2">
            <PriceRow label="Price">{money(summary.originalAmount)}</PriceRow>
            {summary.codeDiscount > 0 && (
              <PriceRow
                label={`Discount (${summary.discountCode})`}
                className="text-emerald-800"
              >
                -{money(summary.codeDiscount)}
              </PriceRow>
            )}
            {summary.welcomeDiscount > 0 && (
              <PriceRow label="Welcome discount" className="text-emerald-800">
                -{money(summary.welcomeDiscount)}
              </PriceRow>
            )}
            {summary.taxAmount > 0 && (
              <PriceRow label="GST">{money(summary.taxAmount)}</PriceRow>
            )}
            {summary.credits > 0 && (
              <PriceRow label="Referral credits" className="text-emerald-800">
                -{money(summary.credits)}
              </PriceRow>
            )}
          </div>
          <PriceTotal>{money(summary.amount)}</PriceTotal>
        </>
      }
    />
  );
}
