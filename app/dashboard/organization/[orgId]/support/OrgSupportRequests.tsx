"use client";

/** Organization-owned correspondence, filtered by current operations/billing grants. */

import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { LinkRow } from "@/components/dashboard/LinkRow";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { useListParams } from "@/hooks/useListParams";
import { caseKeyOf } from "@/lib/support/case-key";
import { CASE_TOPIC_LABEL, ticketTopic } from "@/lib/support/case-topic";
import { supportKeys } from "@/lib/support/support-keys";
import { useZoneClock } from "@/lib/time/use-zone-clock";

import { caseState } from "./case-state";

const PAGE_SIZE = 20;

interface OrgTicketRow {
  id: string;
  referenceNumber: string | null;
  title: string;
  issueType: string | null;
  category: string | null;
  status: string;
  createdAt: string;
  requesterName: string | null;
}

interface OrgTicketsPage {
  data: OrgTicketRow[];
  total: number;
}

export function OrgSupportRequests({ orgId }: Readonly<{ orgId: string }>) {
  const { page, setPage } = useListParams();
  const clock = useZoneClock();
  const { data, error, refetch } = useQuery({
    queryKey: supportKeys.orgRequests(orgId, page),
    queryFn: async (): Promise<OrgTicketsPage> => {
      const res = await fetch(
        `/api/organizations/${orgId}/support-tickets?page=${page}&pageSize=${PAGE_SIZE}`,
      );
      if (!res.ok) throw new Error(`Request failed: ${res.status}`);
      return res.json();
    },
    placeholderData: keepPreviousData,
    refetchOnMount: "always",
  });

  const list = () => {
    if (error && !data) {
      return (
        <ErrorState
          title="We couldn’t load your cases"
          description="Your cases and our replies are safe. Check your connection and try again."
          onRetry={() => void refetch()}
        />
      );
    }
    if (!data) return <PanelSkeleton />;
    if (data.data.length === 0) {
      return (
        <EmptyState
          className="px-5"
          title="No cases yet"
          description="Questions your organisation sends to Familiarise, and our replies, show here."
        />
      );
    }
    return (
      <PanelRows>
        {data.data.map((t) => (
          <LinkRow
            key={t.id}
            href={`/dashboard/organization/${orgId}/support/requests/${caseKeyOf({ kind: "case", id: t.id })}`}
            title={t.title}
            detail={[
              t.requesterName,
              clock.date(t.createdAt),
              // The topic the case page header reads, so both name the same category.
              CASE_TOPIC_LABEL[ticketTopic(t)],
              t.referenceNumber,
            ]
              .filter(Boolean)
              .join(" · ")}
          >
            <StatusBadge {...caseState(t.status)} size="sm" />
          </LinkRow>
        ))}
      </PanelRows>
    );
  };

  return (
    <Panel title="Cases" count={data?.total}>
      {list()}
      {data && data.total > PAGE_SIZE && (
        <TablePagination
          className="border-t border-border px-4 py-3 sm:px-5"
          page={page}
          pageSize={PAGE_SIZE}
          total={data.total}
          onPageChange={setPage}
        />
      )}
    </Panel>
  );
}
