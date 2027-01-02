"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  referralPricingSchema,
  type ReferralPricing,
} from "@/lib/referrals/promo-math";
import type { useCheckoutTaxContext } from "./useCheckoutTaxContext";

export const REFERRAL_PRICING_QUERY = "checkout-referral-pricing";

type LoadStatus = "loading" | "loaded" | "failed";

export type ReferralPricingState = {
  data: ReferralPricing | null;
  status: LoadStatus;
  retry: () => unknown;
};

/** The welcome discount and credit limits this buyer gets with this expert; an offering with no expert has none to read. */
export function useReferralPricing(
  expertProfileId: string | null | undefined,
): ReferralPricingState {
  const { data, isError, refetch } = useQuery({
    queryKey: [REFERRAL_PRICING_QUERY, expertProfileId],
    enabled: !!expertProfileId,
    queryFn: async () => {
      const res = await fetch(
        `/api/checkout/referral-pricing?expertProfileId=${encodeURIComponent(expertProfileId ?? "")}`,
        { cache: "no-store" },
      );
      if (!res.ok) throw new Error("Failed to load referral pricing");
      return referralPricingSchema.parse(await res.json());
    },
  });
  let status: LoadStatus = "loading";
  // A failed refresh keeps the older offers, which may no longer be true.
  if (isError) status = "failed";
  else if (data || !expertProfileId) status = "loaded";
  return { data: data ?? null, status, retry: refetch };
}

/**
 * The tax context with the offers folded in: a total is shown, and can be paid, only
 * once everything the server prices with has loaded; one retry asks again for what failed.
 */
export function usePriceTerms(
  tax: ReturnType<typeof useCheckoutTaxContext>,
  { status, retry }: ReferralPricingState,
): ReturnType<typeof useCheckoutTaxContext> {
  return useMemo(() => {
    const parts = new Set([tax.taxContextStatus, status]);
    let taxContextStatus: LoadStatus = "loaded";
    if (parts.has("failed")) taxContextStatus = "failed";
    else if (parts.has("loading")) taxContextStatus = "loading";
    return {
      ...tax,
      taxContextStatus,
      retryTaxContext: () => {
        if (tax.taxContextStatus === "failed") tax.retryTaxContext();
        if (status === "failed") retry();
      },
    };
  }, [tax, status, retry]);
}
