import { PricingReferralsPage } from "@/components/dashboard/backoffice/pricing/PricingReferralsPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";
import { countActiveAdmins } from "@/lib/backoffice/ops-proposals";
import { opensPricingReferrals } from "@/lib/backoffice/pricing-referral-tabs";
import prisma from "@/lib/prisma";

/** Pricing & referrals: open to anyone who is shown at least one of its tabs. */
export default async function BackofficePricingReferralsPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  const { cap } = await requireBackofficePage(
    opensPricingReferrals,
    (await params).tree,
  );
  // The fee schedule names a second admin only while one is active.
  const secondAdminActive =
    can(cap, "payments.read") && (await countActiveAdmins(prisma)) >= 2;
  return <PricingReferralsPage secondAdminActive={secondAdminActive} />;
}
