"use client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { OrgVerificationQueue } from "@/components/dashboard/backoffice/organizations/OrgVerificationQueue";
import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { ExpertsTab } from "@/components/dashboard/backoffice/verification/ExpertsTab";
import { LinkTabs } from "@/components/dashboard/LinkTabs";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { useListParams } from "@/hooks/useListParams";

const TAB_KEYS = ["tab"] as const;

/**
 * Verification: expert applications and, for a viewer who manages
 * organisations, organisations waiting to be verified. Each tab's count is the
 * queue the Verification badge adds up.
 */
export function VerificationPageClient() {
  const { can, basePath } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const showOrganizations = can("organizations.manage");
  const orgs = showOrganizations && filters.tab === "organizations";
  const queues = useBackofficeNavCounts({ detail: true }).data?.queues;
  const experts = `${basePath}/verification`;
  const organisations = `${experts}?tab=organizations`;

  return (
    <div>
      <PageHeader
        title="Verification"
        description="People and organisations asking to be on Familiarise, longest wait first."
      />
      <LinkTabs
        current={orgs ? organisations : experts}
        tabs={[
          {
            label: "Experts",
            href: experts,
            count: queues?.expertVerification?.count,
          },
          ...(showOrganizations
            ? [
                {
                  label: "Organisations",
                  href: organisations,
                  count: queues?.orgVerification?.count,
                },
              ]
            : []),
        ]}
      />
      {orgs ? <OrgVerificationQueue /> : <ExpertsTab />}
    </div>
  );
}
