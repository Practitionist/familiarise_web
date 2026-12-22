"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import { replaceUrl } from "@/lib/navigation/history";

import { EarningsTab } from "./EarningsTab";
import { OrgPayoutsTab } from "./OrgPayoutsTab";
import { PayoutsList } from "./PayoutsList";

const TAB_KEYS = ["tab"] as const;

const PAYOUT_PAGE_TABS = ["payouts", "earnings", "organisations"] as const;
type PayoutPageTab = (typeof PAYOUT_PAGE_TABS)[number];

const TAB_LABEL: Record<PayoutPageTab, string> = {
  payouts: "Payouts",
  earnings: "Earnings",
  organisations: "Organisations",
};

/**
 * The tabs a viewer is shown. Earnings and Organisations are their hold,
 * release and approve actions, so they follow `payouts.manage`.
 */
function payoutPageTabs(canManagePayouts: boolean): PayoutPageTab[] {
  return canManagePayouts ? [...PAYOUT_PAGE_TABS] : ["payouts"];
}

function TabBody({ tab }: Readonly<{ tab: PayoutPageTab }>) {
  switch (tab) {
    case "payouts":
      return <PayoutsList />;
    case "earnings":
      return <EarningsTab />;
    case "organisations":
      return <OrgPayoutsTab />;
  }
}

/**
 * Payouts: expert payouts, and for a viewer who may act on them the earnings
 * behind them and organisation payouts, one tab each in the URL (`?tab=`).
 */
export function PayoutsPage() {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tabs = payoutPageTabs(can("payouts.manage"));
  // A tab the viewer is not shown opens the Payouts tab.
  const tab = tabs.find((key) => key === filters.tab) ?? "payouts";

  if (tabs.length === 1) {
    return (
      <div className="space-y-6">
        <PageHeader title="Payouts" />
        <PayoutsList />
      </div>
    );
  }

  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(value === "payouts" ? pathname : `${pathname}?tab=${value}`);

  return (
    <div className="space-y-6">
      <PageHeader title="Payouts" />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList>
          {tabs.map((key) => (
            <TabsTrigger key={key} value={key}>
              {TAB_LABEL[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab} className="space-y-4">
          <TabBody tab={tab} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
