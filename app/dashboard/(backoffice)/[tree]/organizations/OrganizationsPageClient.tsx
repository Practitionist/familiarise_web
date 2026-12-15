"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { LeadsTab } from "@/components/dashboard/backoffice/organizations/LeadsTab";
import { OrganizationsList } from "@/components/dashboard/backoffice/organizations/OrganizationsList";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import {
  ORGANIZATION_TAB_LABEL,
  organizationTabs,
  type OrganizationTab,
} from "@/lib/backoffice/organization-tabs";
import { replaceUrl } from "@/lib/navigation/history";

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
 * Organizations: every organisation, the ones waiting on an operator, and the
 * lead pipeline, one tab each in the URL (`?tab=`).
 */
export default function OrganizationsPageClient() {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tabs = organizationTabs(can);
  // A tab the viewer is not shown opens the first tab.
  const tab = tabs.find((key) => key === filters.tab) ?? DEFAULT_TAB;

  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(value === DEFAULT_TAB ? pathname : `${pathname}?tab=${value}`);

  return (
    <div className="space-y-6">
      <PageHeader title="Organizations" />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList>
          {tabs.map((key) => (
            <TabsTrigger key={key} value={key}>
              {ORGANIZATION_TAB_LABEL[key]}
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
