"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { OrgVerificationQueue } from "@/components/dashboard/backoffice/organizations/OrgVerificationQueue";
import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { ExpertsTab } from "@/components/dashboard/backoffice/verification/ExpertsTab";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import { replaceUrl } from "@/lib/navigation/history";

const TAB_KEYS = ["tab"] as const;

const withCount = (label: string, count: number | undefined) =>
  count === undefined ? label : `${label} (${count})`;

/**
 * Verification: expert applications and, for a viewer who manages
 * organizations, organizations waiting on verification. Each tab's count is the
 * queue the Verification badge adds up, read from the same counts.
 */
export function VerificationPageClient() {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const showOrganizations = can("organizations.manage");
  const tab =
    showOrganizations && filters.tab === "organizations"
      ? "organizations"
      : "experts";
  const queues = useBackofficeNavCounts({ detail: true }).data?.queues;

  // Each tab owns its search, filters and page, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(
      value === "organizations" ? `${pathname}?tab=organizations` : pathname,
    );

  return (
    <div className="space-y-6">
      <PageHeader title="Verification" />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList>
          <TabsTrigger value="experts">
            {withCount("Experts", queues?.expertVerification?.count)}
          </TabsTrigger>
          {showOrganizations && (
            <TabsTrigger value="organizations">
              {withCount("Organizations", queues?.orgVerification?.count)}
            </TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="experts" className="space-y-4">
          <ExpertsTab />
        </TabsContent>
        {showOrganizations && (
          <TabsContent value="organizations" className="space-y-4">
            <OrgVerificationQueue />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
