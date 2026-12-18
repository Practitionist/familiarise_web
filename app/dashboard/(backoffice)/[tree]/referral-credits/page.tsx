import { PricingReferralsPage } from "@/components/dashboard/backoffice/pricing/PricingReferralsPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { opensPricingReferrals } from "@/lib/backoffice/pricing-referral-tabs";

/** Pricing & referrals: open to anyone who is shown at least one of its tabs. */
export default async function BackofficePricingReferralsPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  await requireBackofficePage(opensPricingReferrals, (await params).tree);
  return <PricingReferralsPage />;
}
