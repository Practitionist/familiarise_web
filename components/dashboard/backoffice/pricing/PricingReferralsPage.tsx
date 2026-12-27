"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { SectionTabs } from "@/components/dashboard/backoffice/money/money-parts";
import { CreditsTab } from "@/components/dashboard/backoffice/referrals/CreditsTab";
import { FeeWaiversTab } from "@/components/dashboard/backoffice/referrals/FeeWaiversTab";
import { HeldReferralsPanel } from "@/components/dashboard/backoffice/referrals/HeldReferralsPanel";
import { ProgramEconomicsTab } from "@/components/dashboard/backoffice/referrals/ProgramEconomicsTab";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import {
  PRICING_REFERRAL_GROUPS,
  PRICING_REFERRAL_TAB_LABEL,
  pricingReferralTabs,
  type PricingReferralTab,
} from "@/lib/backoffice/pricing-referral-tabs";
import { replaceUrl } from "@/lib/navigation/history";

import { DiscountCodesTab } from "./DiscountCodesTab";
import { FeeScheduleTab } from "./FeeScheduleTab";
import { TrialPricingTab } from "./TrialPricingTab";

const TAB_KEYS = ["tab"] as const;

const ABOUT: Record<PricingReferralTab, string> = {
  fees: "What we keep from each session, now and from a later day.",
  "trial-pricing": "The lowest price an expert can ask for a trial session.",
  "discount-codes": "Codes that take money off at checkout.",
  config: "What a referral pays, and the most we spend on them.",
  waivers: "Sessions on which an expert pays us no fee.",
  credits: "Money people hold with us to spend on sessions.",
  held: "Referrals that looked unusual. Nothing is paid until you decide.",
};

function TabBody({ tab }: Readonly<{ tab: PricingReferralTab }>) {
  switch (tab) {
    case "fees":
      return <FeeScheduleTab />;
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
 * Prices and referrals: Prices, Codes and Referrals, each with its own parts,
 * the open part in the URL (`?tab=`). A viewer is shown the parts they hold and
 * lands on the first of them.
 */
export function PricingReferralsPage() {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tabs = pricingReferralTabs(can);
  // No tab named, or one the viewer is not shown, opens their first tab.
  const tab = tabs.find((key) => key === filters.tab) ?? tabs[0];
  if (!tab) return <PageHeader title="Prices and referrals" />;

  const groups = PRICING_REFERRAL_GROUPS.map((group) => ({
    label: group.label,
    tabs: group.tabs.filter((key) => tabs.includes(key)),
  })).filter((group) => group.tabs.length > 0);
  const open = groups.find((group) => group.tabs.includes(tab)) ?? groups[0];

  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(value === tabs[0] ? pathname : `${pathname}?tab=${value}`);

  const body =
    open.tabs.length === 1 ? (
      <TabBody tab={tab} />
    ) : (
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList className="h-auto">
          {open.tabs.map((key) => (
            <TabsTrigger key={key} value={key} className="min-h-9">
              {PRICING_REFERRAL_TAB_LABEL[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab} className="mt-6 space-y-6">
          <TabBody tab={tab} />
        </TabsContent>
      </Tabs>
    );

  return (
    <>
      <PageHeader title="Prices and referrals" description={ABOUT[tab]} />
      {groups.length === 1 ? (
        body
      ) : (
        <SectionTabs
          tabs={groups.map((group) => ({
            value: group.label,
            label: group.label,
          }))}
          value={open.label}
          onChange={(label) => {
            const group = groups.find((g) => g.label === label);
            if (group) onTabChange(group.tabs[0]);
          }}
        >
          {body}
        </SectionTabs>
      )}
    </>
  );
}
