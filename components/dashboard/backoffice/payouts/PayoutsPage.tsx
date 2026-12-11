"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import { replaceUrl } from "@/lib/navigation/history";

import { ApprovalsTab } from "./ApprovalsTab";
import { EarningsTab } from "./EarningsTab";
import { OrgPayoutsTab } from "./OrgPayoutsTab";
import { PayoutsList } from "./PayoutsList";

const TAB_KEYS = ["tab"] as const;

const PAYOUT_PAGE_TABS = [
  "payouts",
  "earnings",
  "organisations",
  "approvals",
] as const;
type PayoutPageTab = (typeof PAYOUT_PAGE_TABS)[number];

const TAB_LABEL: Record<PayoutPageTab, string> = {
  payouts: "Payouts",
  earnings: "Earnings",
  organisations: "Organisations",
  approvals: "Approvals",
};

/**
 * The tabs a viewer is shown. Earnings and Organisations are their hold,
 * release and approve actions, so they follow `payouts.manage`; Approvals
 * shows only while it has a use for this viewer.
 */
function payoutPageTabs(args: {
  canManagePayouts: boolean;
  showApprovals: boolean;
}): PayoutPageTab[] {
  const shown: Record<PayoutPageTab, boolean> = {
    payouts: true,
    earnings: args.canManagePayouts,
    organisations: args.canManagePayouts,
    approvals: args.showApprovals,
  };
  return PAYOUT_PAGE_TABS.filter((tab) => shown[tab]);
}

function TabBody({
  tab,
  viewerId,
}: Readonly<{ tab: PayoutPageTab; viewerId: string }>) {
  switch (tab) {
    case "payouts":
      return <PayoutsList />;
    case "earnings":
      return <EarningsTab />;
    case "organisations":
      return <OrgPayoutsTab />;
    case "approvals":
      return <ApprovalsTab viewerId={viewerId} />;
  }
}

/**
 * Payouts: expert payouts, and for a viewer who may act on them the earnings
 * behind them, organisation payouts and second approvals, one tab each in the
 * URL (`?tab=`).
 */
export function PayoutsPage({
  viewerId,
  showApprovals,
}: Readonly<{
  viewerId: string;
  /** Whether Approvals has a use for this viewer, read by the server page. */
  showApprovals: boolean;
}>) {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tabs = payoutPageTabs({
    canManagePayouts: can("payouts.manage"),
    showApprovals,
  });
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
          <TabBody tab={tab} viewerId={viewerId} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
