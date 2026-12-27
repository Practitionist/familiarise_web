"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { LeadsTab } from "@/components/dashboard/backoffice/organizations/LeadsTab";
import { OrganizationsList } from "@/components/dashboard/backoffice/organizations/OrganizationsList";
import { LinkTabs } from "@/components/dashboard/LinkTabs";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { useListParams } from "@/hooks/useListParams";
import {
  ORGANIZATION_TAB_LABEL,
  organizationTabs,
  type OrganizationTab,
} from "@/lib/backoffice/organization-tabs";

const TAB_KEYS = ["tab"] as const;
const DEFAULT_TAB: OrganizationTab = "all";

function TabBody({ tab }: Readonly<{ tab: OrganizationTab }>) {
  switch (tab) {
    case "all":
    case "needs-action":
      // Keyed, so the two lists never share a row cursor.
      return <OrganizationsList key={tab} view={tab} />;
    case "leads":
      return <LeadsTab />;
  }
}

/**
 * Organisations: every organisation, the ones waiting on an operator, and the
 * lead pipeline, one tab each in the URL (`?tab=`).
 */
export default function OrganizationsPageClient() {
  const pathname = usePathname() ?? "";
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tabs = organizationTabs(can);
  // A tab the viewer is not shown opens the first tab.
  const tab = tabs.find((key) => key === filters.tab) ?? DEFAULT_TAB;
  const href = (key: OrganizationTab) =>
    key === DEFAULT_TAB ? pathname : `${pathname}?tab=${key}`;

  return (
    <div>
      <PageHeader
        title="Organisations"
        description="Companies, institutes and clubs on Familiarise."
      />
      <LinkTabs
        current={href(tab)}
        tabs={tabs.map((key) => ({
          label: ORGANIZATION_TAB_LABEL[key],
          href: href(key),
        }))}
      />
      <TabBody tab={tab} />
    </div>
  );
}
