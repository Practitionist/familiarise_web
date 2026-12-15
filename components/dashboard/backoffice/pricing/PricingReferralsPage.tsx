"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CreditsTab } from "@/components/dashboard/backoffice/referrals/CreditsTab";
import { FeeWaiversTab } from "@/components/dashboard/backoffice/referrals/FeeWaiversTab";
import { HeldReferralsPanel } from "@/components/dashboard/backoffice/referrals/HeldReferralsPanel";
import { ProgramEconomicsTab } from "@/components/dashboard/backoffice/referrals/ProgramEconomicsTab";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import {
  PRICING_REFERRAL_TAB_LABEL,
  pricingReferralTabs,
  type PricingReferralTab,
} from "@/lib/backoffice/pricing-referral-tabs";
import { replaceUrl } from "@/lib/navigation/history";

import { DiscountCodesTab } from "./DiscountCodesTab";
import { FeeScheduleTab } from "./FeeScheduleTab";
import { TrialPricingTab } from "./TrialPricingTab";

const TAB_KEYS = ["tab"] as const;

function TabBody({
  tab,
  secondAdminActive,
}: Readonly<{ tab: PricingReferralTab; secondAdminActive: boolean }>) {
  switch (tab) {
    case "fees":
      return <FeeScheduleTab secondAdminActive={secondAdminActive} />;
    case "trial-pricing":
      return <TrialPricingTab />;
    case "discount-codes":
      return <DiscountCodesTab />;
    case "config":
      return <ProgramEconomicsTab />;
    case "waivers":
      return <FeeWaiversTab />;
    case "credits":
      return <CreditsTab />;
    case "held":
      return <HeldReferralsPanel />;
  }
}

/**
 * Pricing & referrals: the fee schedule, trial pricing, discount codes and the
 * referral programme, one tab each in the URL (`?tab=`). A viewer is shown the
 * tabs they hold and lands on the first of them.
 */
export function PricingReferralsPage({
  secondAdminActive,
}: Readonly<{
  /** Whether two or more admins are active, read by the server page. */
  secondAdminActive: boolean;
}>) {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tabs = pricingReferralTabs(can);
  // No tab named, or one the viewer is not shown, opens their first tab.
  const tab = tabs.find((key) => key === filters.tab) ?? tabs[0];
  if (!tab) return <PageHeader title="Pricing & referrals" />;

  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(value === tabs[0] ? pathname : `${pathname}?tab=${value}`);

  return (
    <div className="space-y-6">
      <PageHeader title="Pricing & referrals" />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList>
          {tabs.map((key) => (
            <TabsTrigger key={key} value={key}>
              {PRICING_REFERRAL_TAB_LABEL[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab} className="space-y-4">
          <TabBody tab={tab} secondAdminActive={secondAdminActive} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
