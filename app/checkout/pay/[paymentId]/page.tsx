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
import { formatCurrencyAmount } from "@/utils/formatting";

import { ViewerLocalTime } from "../../plans/trial/[trialId]/ViewerLocalTime";
import { PayExistingOrder } from "./PayExistingOrder";

/**
 * #1775 P-1 — the pay page for an order that already exists (an approval
 * pay-link or a paid trial). The Razorpay "link" is the order id, so this page
 * is where every Pay button and the pay-link email land.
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
              <Link href={state.doneHref}>Go to your booking</Link>
            </Button>
          </>
        }
      />
    );
  }

  const { summary } = state;
  const money = (paise: number) =>
    formatCurrencyAmount(paise, summary.currency);

  return (
    <PayExistingOrder
      order={{
        ...state.order,
        holdExpiresAt: summary.expiresAt?.toISOString() ?? null,
      }}
      description={summary.description ?? "Booking payment"}
      needsBuyerState={state.needsBuyerState}
      taxContext={state.taxContext}
      back={back}
      details={
        <CheckoutSection>
          <h1 className="text-xl font-semibold">Complete your payment</h1>
          {summary.description && (
            <CheckoutDetailRow label="You are paying for">
              {summary.description}
            </CheckoutDetailRow>
          )}
          {summary.expiresAt && (
            <CheckoutDetailRow label="This payment link is open until">
              <ViewerLocalTime value={summary.expiresAt.toISOString()} />
            </CheckoutDetailRow>
          )}
        </CheckoutSection>
      }
      priceRows={
        <>
          <h2 className="font-semibold">Price</h2>
          <div className="grid gap-2">
            <PriceRow label="Price">{money(summary.originalAmount)}</PriceRow>
            {summary.taxAmount > 0 && (
              <PriceRow label="GST">{money(summary.taxAmount)}</PriceRow>
            )}
          </div>
          <PriceTotal>{money(summary.amount)}</PriceTotal>
        </>
      }
    />
  );
}
