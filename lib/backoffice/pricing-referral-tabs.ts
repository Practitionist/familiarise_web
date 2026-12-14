/**
 * The tabs of Pricing & referrals and who is shown each. Pure: no Prisma client.
 */

import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";

const PRICING_REFERRAL_TABS = [
  "fees",
  "trial-pricing",
  "discount-codes",
  "config",
  "waivers",
  "credits",
  "held",
] as const;
export type PricingReferralTab = (typeof PRICING_REFERRAL_TABS)[number];

export const PRICING_REFERRAL_TAB_LABEL: Record<PricingReferralTab, string> = {
  fees: "Fee schedule",
  "trial-pricing": "Trial pricing",
  "discount-codes": "Discount codes",
  config: "Programme economics",
  waivers: "Fee waivers",
  credits: "Credits",
  held: "Held referrals",
};

/** The surface each tab's own read route requires, so a shown tab always loads. */
const TAB_SURFACE: Record<PricingReferralTab, BackofficeSurface> = {
  fees: "payments.read",
  "trial-pricing": "trialPricing.manage",
  "discount-codes": "discounts.manage",
  config: "referrals.read",
  waivers: "referrals.read",
  credits: "referrals.read",
  held: "referrals.manage",
};

type SurfaceCheck = (surface: BackofficeSurface) => boolean;

/** The tabs a viewer is shown, in page order; the first is the one the page opens on. */
export function pricingReferralTabs(can: SurfaceCheck): PricingReferralTab[] {
  return PRICING_REFERRAL_TABS.filter((tab) => can(TAB_SURFACE[tab]));
}

/** Whether a viewer may open the page at all: they are shown at least one tab. */
export function opensPricingReferrals(can: SurfaceCheck): boolean {
  return pricingReferralTabs(can).length > 0;
}
