"use client";

import { usePathname } from "next/navigation";

import { OrgDetailHeader } from "@/components/dashboard/backoffice/organizations/OrgDetailHeader";
import {
  OrgInvoicesTab,
  OrgPaymentsTab,
  OrgPayoutsTab,
} from "@/components/dashboard/backoffice/organizations/OrgMoneyTabs";
import { OrgOverviewTab } from "@/components/dashboard/backoffice/organizations/OrgOverviewTab";
import {
  OrgBookingsTab,
  OrgContractsTab,
  OrgMembersTab,
} from "@/components/dashboard/backoffice/organizations/OrgRecordTabs";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import {
  ORG_DETAIL_TAB_LABEL,
  ORG_DETAIL_TABS,
  type OrgDetailTab,
} from "@/lib/backoffice/org-detail-schemas";
import { replaceUrl } from "@/lib/navigation/history";

const TAB_KEYS = ["tab"] as const;
const DEFAULT_TAB: OrgDetailTab = "overview";

/** The tab's name, with its count where the page's own read has one. */
function tabLabel(tab: OrgDetailTab, counts: OrgDetail["counts"]): string {
  const label = ORG_DETAIL_TAB_LABEL[tab];
  if (tab === "members") return `${label} (${counts.members})`;
  if (tab === "contracts") return `${label} (${counts.contracts})`;
  return label;
}

function TabBody({
  tab,
  org,
  invoicesHref,
}: Readonly<{ tab: OrgDetailTab; org: OrgDetail; invoicesHref: string }>) {
  switch (tab) {
    case "overview":
      return <OrgOverviewTab org={org} invoicesHref={invoicesHref} />;
    case "members":
      return <OrgMembersTab orgId={org.id} />;
    case "bookings":
      return <OrgBookingsTab orgId={org.id} />;
    case "invoices":
      return <OrgInvoicesTab orgId={org.id} orgName={org.name} />;
    case "payments":
      return <OrgPaymentsTab orgId={org.id} />;
    case "payouts":
      return <OrgPayoutsTab orgId={org.id} />;
    case "contracts":
      return <OrgContractsTab orgId={org.id} />;
  }
}

/**
 * One organisation. The header and the Overview arrive with the page; each
 * other tab is in the URL (`?tab=`) and reads its ten newest rows when opened.
 */
export function OrgDetailClient({ org }: Readonly<{ org: OrgDetail }>) {
  const pathname = usePathname();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  // An unknown tab opens the Overview.
  const tab = ORG_DETAIL_TABS.find((key) => key === filters.tab) ?? DEFAULT_TAB;
  const onTabChange = (value: string) =>
    replaceUrl(value === DEFAULT_TAB ? pathname : `${pathname}?tab=${value}`);

  return (
    <>
      <OrgDetailHeader org={org} />
      <DashboardContent>
        <Tabs value={tab} onValueChange={onTabChange}>
          <TabsList>
            {ORG_DETAIL_TABS.map((key) => (
              <TabsTrigger key={key} value={key}>
                {tabLabel(key, org.counts)}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value={tab} className="space-y-4">
            <TabBody
              tab={tab}
              org={org}
              invoicesHref={`${pathname}?tab=invoices`}
            />
          </TabsContent>
        </Tabs>
      </DashboardContent>
    </>
  );
}
