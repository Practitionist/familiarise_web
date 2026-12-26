"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Initials,
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { OperatorTime } from "@/lib/time/operator-time";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { useListParams } from "@/hooks/useListParams";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  organizationListPageSchema,
  type OrganizationListItem as QueuedOrg,
} from "@/lib/backoffice/people-list-schemas";

const PAGE_SIZE = 25;

/**
 * Organisations waiting to be verified (the tab and its nav badge share
 * `queue=verification`), with the page in the URL. A row opens the record,
 * which has the GST and registration facts.
 */
export function OrgVerificationQueue() {
  const { basePath } = useBackofficeCapability();
  const { page, setPage } = useListParams();
  const { data, isLoading, isPlaceholderData, error, refetch } = useQuery({
    queryKey: ["admin-organizations", "verification-queue", page],
    queryFn: async () => {
      const params = new URLSearchParams({
        queue: "verification",
        page: String(page),
        limit: String(PAGE_SIZE),
      });
      const res = await fetch(`/api/admin/organizations?${params}`);
      return readListBody(
        res,
        organizationListPageSchema,
        "Organisations could not load.",
      );
    },
    placeholderData: keepPreviousData,
  });
  // Only this page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    page,
    setPage,
    isPlaceholderData ? undefined : data?.pagination.total,
    PAGE_SIZE,
  );

  const orgs = data?.data ?? [];
  return (
    <ListPanel
      loading={isLoading && !data}
      failed={Boolean(error) && !data}
      onRetry={() => void refetch()}
      errorTitle="Organisations could not load"
      stale={isPlaceholderData}
      isEmpty={orgs.length === 0}
      empty={
        <EmptyState
          title="Nobody is waiting"
          description="Organisations asking to be verified show here."
        />
      }
      pagination={
        data && {
          page,
          pageSize: PAGE_SIZE,
          total: data.pagination.total,
          onPageChange: setPage,
        }
      }
    >
      {orgs.map((org) => (
        <ListRow
          key={org.id}
          href={`${basePath}/organizations/${org.id}`}
          lead={<Initials name={org.name} />}
          title={org.name}
          detail={[
            `${org._count.orgMemberships} ${org._count.orgMemberships === 1 ? "member" : "members"}`,
            org.billingEmail,
          ]
            .filter(Boolean)
            .join(" · ")}
          meta={
            <span className="text-[13px] text-muted-foreground">
              Created <OperatorTime value={org.createdAt} kind="date" />
            </span>
          }
        />
      ))}
    </ListPanel>
  );
}
