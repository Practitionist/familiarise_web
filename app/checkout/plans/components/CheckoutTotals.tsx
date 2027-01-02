"use client";

import { Button } from "@/components/ui/button";
import { EmiHint } from "@/app/checkout/components/CheckoutFlags";
import { PriceRow, PriceTotal } from "@/app/checkout/components/CheckoutSplit";
import { formatPercentage, type PricingBreakdown } from "../math";

type TaxContextStatus = "loading" | "loaded" | "failed";

/**
 * Tax, credits and the total depend on the server's GST regime and the buyer's offers, so
 * they render only once both have loaded; a failed load offers a retry, never a guess.
 */
export function CheckoutTotals({
  pricing,
  formatPrice,
  taxContext,
}: Readonly<{
  pricing: PricingBreakdown;
  formatPrice: (paise: number) => string;
  taxContext: {
    taxContextStatus: TaxContextStatus;
    retryTaxContext: () => void;
  };
}>) {
  if (taxContext.taxContextStatus === "loading") {
    return (
      <p className="text-sm text-muted-foreground">
        Calculating tax and total…
      </p>
    );
  }
  if (taxContext.taxContextStatus === "failed") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p className="text-red-700">
          We couldn&apos;t load the total for this booking.
        </p>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={taxContext.retryTaxContext}
        >
          Try again
        </Button>
      </div>
    );
  }
  return (
    <>
      {/* No tax row while GST is not charged. */}
      {pricing.taxAmount > 0 && (
        <PriceRow label={`GST (${formatPercentage(pricing.taxRate)})`}>
          {formatPrice(pricing.taxAmount)}
        </PriceRow>
      )}
      {pricing.creditsApplied > 0 && (
        <PriceRow label="Referral credits" className="text-emerald-800">
          -{formatPrice(pricing.creditsApplied)}
        </PriceRow>
      )}
      <PriceTotal>{formatPrice(pricing.total)}</PriceTotal>
    </>
  );
}

/** The EMI hint for the total, shown only beside a loaded total. */
export function CheckoutTotalNotes({
  totalPaise,
  organizationId,
  taxContextStatus,
}: Readonly<{
  totalPaise: number;
  organizationId: string | null;
  taxContextStatus: TaxContextStatus;
}>) {
  if (taxContextStatus !== "loaded") return null;
  return <EmiHint totalPaise={totalPaise} organizationId={organizationId} />;
}
