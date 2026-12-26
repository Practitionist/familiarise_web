"use client";

/** The organisation's share of each booking: all of them, or the ones in one payout. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Refreshing } from "@/components/dashboard/form/parts";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { useListParams } from "@/hooks/useListParams";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { RefusalError } from "@/lib/dashboard/org-commerce/request";
import { shortDate } from "../billing/billing-words";
import { FigureRow } from "../FigureRow";
import {
  fetchEarnings,
  payoutsKey,
  type Earning,
  type EarningsPage,
} from "./payout-api";
import { EARNING_FILTERS, EARNING_MEANS, earningState } from "./payout-words";

const NONE: EarningsPage = { data: [], pagination: { total: 0, limit: 20 } };

/** One booking's line: when it was booked, what its expert gets, and any refund. */
function detailOf(e: Earning): string {
  const parts = [`Booked ${shortDate(e.createdAt)}`];
  if (e.expertName && e.expertSharePaise > 0 && e.status !== "REFUNDED") {
    parts.push(`${e.expertName} gets ${rupees(e.expertSharePaise)}`);
  } else if (e.expertName) parts.push(e.expertName);
  if (e.refundedAmountPaise > 0) {
    parts.push(`${rupees(e.refundedAmountPaise)} refunded`);
  }
  return parts.join(" · ");
}

export function EarningRows({
  orgId,
  title,
  payoutId,
}: Readonly<{ orgId: string; title: string; payoutId?: string }>) {
  const list = useListParams({ filterKeys: ["status"] });
  const status = payoutId ? null : list.filters.status;
  const filters = { page: list.page, status, payoutId };
  const earnings = useQuery({
    queryKey: [...payoutsKey(orgId), "earnings", filters],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      try {
        return await fetchEarnings(orgId, filters);
      } catch (error) {
        // Hosting is off for this organisation, so it has none.
        if (error instanceof RefusalError && error.status === 404) return NONE;
        throw error;
      }
    },
  });

  if (earnings.isError && !earnings.data) {
    return (
      <ErrorState
        title="We couldn’t load your earnings"
        description="They’re safe, and this isn’t a zero balance. Check your connection and try again."
        onRetry={() => void earnings.refetch()}
      />
    );
  }
  if (!earnings.data) return <PanelRowsSkeleton rows={5} />;
  const { data: rows, pagination } = earnings.data;
  const means = status && EARNING_MEANS[status];

  return (
    <Panel title={title} count={pagination.total}>
      {!payoutId && (pagination.total > 0 || status !== null) && (
        <div className="space-y-2 border-b border-border px-4 py-3 sm:px-5">
          <FilterBar
            selects={[
              {
                key: "status",
                label: "Status",
                value: status ?? "any",
                onChange: (v) =>
                  list.setFilter("status", v === "any" ? null : v),
                options: EARNING_FILTERS,
              },
            ]}
          />
          {means && (
            <p className="text-[13px] text-muted-foreground">{means}</p>
          )}
        </div>
      )}
      <Refreshing when={earnings.isPlaceholderData}>
        {rows.length === 0 && status !== null && (
          <NoResults onClear={list.clear} />
        )}
        {rows.length === 0 && status === null && (
          <EmptyState
            className="px-5"
            title="No earnings yet"
            description="Each paid booking with one of your experts adds your share here."
          />
        )}
        {rows.length > 0 && (
          <PanelRows>
            {rows.map((e) => (
              <FigureRow
                key={e.id}
                title={e.title ?? "A booking"}
                detail={detailOf(e)}
                figure={rupees(e.orgSharePaise - e.refundedAmountPaise)}
                badge={
                  !payoutId && (
                    <StatusBadge {...earningState(e.status)} size="sm" />
                  )
                }
              />
            ))}
          </PanelRows>
        )}
      </Refreshing>
      {pagination.total > pagination.limit && (
        <TablePagination
          className="border-t border-border px-4 py-3 sm:px-5"
          page={list.page}
          pageSize={pagination.limit}
          total={pagination.total}
          onPageChange={list.setPage}
        />
      )}
    </Panel>
  );
}

export function OrgEarningsPanel({ orgId }: Readonly<{ orgId: string }>) {
  return (
    <>
      <EarningRows orgId={orgId} title="Earnings" />
      <p className="text-sm text-muted-foreground">
        Each amount is your share of one booking, before tax (TDS).
      </p>
    </>
  );
}
