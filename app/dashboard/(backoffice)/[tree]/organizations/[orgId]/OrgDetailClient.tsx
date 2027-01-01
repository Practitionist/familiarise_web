"use client";

import { usePathname } from "next/navigation";

import { OrgCreditLimit } from "@/components/dashboard/backoffice/organizations/OrgCreditLimit";
import { OrgDetailHeader } from "@/components/dashboard/backoffice/organizations/OrgDetailHeader";
import {
  OrgInvoicesTab,
  OrgPaymentsTab,
  OrgPayoutsTab,
} from "@/components/dashboard/backoffice/organizations/OrgMoneyTabs";
import {
  hasWallet,
  OrgWallet,
} from "@/components/dashboard/backoffice/organizations/OrgWallet";
import { OrgWalletDebt } from "@/components/dashboard/backoffice/organizations/OrgWalletDebt";
import { OrgOverviewTab } from "@/components/dashboard/backoffice/organizations/OrgOverviewTab";
import {
  OrgBookingsTab,
  OrgContractsTab,
  OrgMembersTab,
} from "@/components/dashboard/backoffice/organizations/OrgRecordTabs";
import { RecordLayout } from "@/components/dashboard/backoffice/record-parts";
import { LinkTabs } from "@/components/dashboard/LinkTabs";
import { useListParams } from "@/hooks/useListParams";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import {
  ORG_DETAIL_TAB_LABEL,
  ORG_DETAIL_TABS,
  type OrgDetailTab,
} from "@/lib/backoffice/org-detail-schemas";

const TAB_KEYS = ["tab"] as const;
const DEFAULT_TAB: OrgDetailTab = "overview";

/** How many sit behind a tab, where the page's own read says. */
function tabCount(
  tab: OrgDetailTab,
  counts: OrgDetail["counts"],
): number | undefined {
  if (tab === "members") return counts.members;
  if (tab === "contracts") return counts.contracts;
  return undefined;
}

function TabBody({
  tab,
  org,
  invoicesHref,
}: Readonly<{ tab: OrgDetailTab; org: OrgDetail; invoicesHref: string }>) {
  const onInvoice = org.billingAccount?.fundingSource === "INVOICE";
  switch (tab) {
    case "overview":
      return (
        <RecordLayout
          side={
            (onInvoice ||
              hasWallet(org.billingAccount) ||
              org.walletDebtPaise > 0) && (
              <>
                {onInvoice && <OrgCreditLimit org={org} />}
                <OrgWallet org={org} />
                <OrgWalletDebt org={org} />
              </>
            )
          }
        >
          <OrgOverviewTab org={org} invoicesHref={invoicesHref} />
        </RecordLayout>
      );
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
  const pathname = usePathname() ?? "";
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  // An unknown tab opens the Overview.
  const tab = ORG_DETAIL_TABS.find((key) => key === filters.tab) ?? DEFAULT_TAB;
  const href = (key: OrgDetailTab) =>
    key === DEFAULT_TAB ? pathname : `${pathname}?tab=${key}`;

  return (
    <>
      <OrgDetailHeader org={org} />
      <LinkTabs
        current={href(tab)}
        tabs={ORG_DETAIL_TABS.map((key) => ({
          label: ORG_DETAIL_TAB_LABEL[key],
          href: href(key),
          count: tabCount(key, org.counts),
        }))}
      />
      <TabBody tab={tab} org={org} invoicesHref={href("invoices")} />
    </>
  );
}
