"use client";

import Link from "next/link";

import { OUTLINE, PRIMARY } from "@/components/explore/details/styles";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { trialBookingHref } from "@/lib/explore/plan-selection";
import type { TrialOffer } from "@/lib/trials/plan-offer";
import { cn } from "@/utils/tailwind";

export interface TrialPlan {
  id: string;
  expertProfileId: string;
  trialDurationMinutes: number;
  trialPricePaise: number;
}

/** Why there is no trial to book, or null when there is one. */
export function trialClosedReason(offer: TrialOffer, mentorName: string) {
  if (offer === "open") return null;
  return offer === "held"
    ? `You have already booked or had a trial with ${mentorName}.`
    : `${mentorName} isn’t taking new trials right now.`;
}

/** Books this plan's trial on the expert's page. */
export function TrialLink({
  plan,
  solid = false,
  className,
}: Readonly<{ plan: TrialPlan; solid?: boolean; className?: string }>) {
  const { formatBuyerPriceLabel } = useBuyerPrice();
  const minutes = plan.trialDurationMinutes;
  return (
    <Link
      href={trialBookingHref(plan.expertProfileId, plan.id)}
      className={cn(solid ? PRIMARY : OUTLINE, className)}
    >
      {plan.trialPricePaise > 0
        ? `Book a ${minutes}-minute trial for ${formatBuyerPriceLabel(plan.trialPricePaise)}`
        : `Book a free ${minutes}-minute trial`}
    </Link>
  );
}

/** What a trial is, in the words above its button. */
export function TrialTerms({ plan }: Readonly<{ plan: TrialPlan }>) {
  const { formatBuyerPriceLabel } = useBuyerPrice();
  const minutes = plan.trialDurationMinutes;
  return (
    <p className="max-w-[34em] text-fluid-lg">
      {plan.trialPricePaise > 0
        ? `A trial is ${formatBuyerPriceLabel(plan.trialPricePaise)} for ${minutes} minutes.`
        : `A trial is free and lasts ${minutes} minutes.`}{" "}
      It’s a separate session, and there’s one per expert.
      {plan.trialPricePaise === 0 && " A free trial has no chat."}
    </p>
  );
}
