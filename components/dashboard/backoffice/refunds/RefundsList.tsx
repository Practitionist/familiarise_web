"use client";

import { RefundStatus } from "@prisma/client";
import { usePathname } from "next/navigation";
import { useMemo } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DateRangeInputs } from "@/components/dashboard/backoffice/DateRangeInputs";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar, TOOLBAR_FILTERS } from "@/components/dashboard/FilterBar";
import { Stat, StatRow } from "@/components/dashboard/Stat";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import {
  refundListPageSchema,
  type RefundListItem,
} from "@/lib/backoffice/money-list-schemas";

import { RefundRowActions, refundColumns } from "./refund-columns";

const REFUNDS_ENDPOINT = "/api/admin/refunds";
/** The refund dialog refreshes this key once a refund goes through. */
export const REFUNDS_QUERY_KEY = "admin-refunds";
const ALL = "all";
const FILTER_KEYS = ["status"] as const;

const statusParam = z.nativeEnum(RefundStatus).nullable().catch(null);

const STATUS_OPTIONS = [
  { value: ALL, label: "All statuses" },
  { value: "PENDING", label: "Pending" },
  { value: "SUCCEEDED", label: "Succeeded" },
  { value: "FAILED", label: "Failed" },
  { value: "CANCELLED", label: "Cancelled" },
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next refund" },
  { keys: "k", does: "Previous refund" },
  { keys: "Enter", does: "Open the payment" },
  { keys: "?", does: "Show this list" },
];

/** The list endpoint's filters for what the URL holds; the CSV export sends the same. */
function refundRequest(
  list: MoneyListParams,
  day: ListDateRange,
): URLSearchParams {
  const status = statusParam.parse(list.filters.status ?? null);
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (list.q) params.set("search", list.q);
  if (day.from) params.set("from", day.from);
  if (day.to) params.set("to", day.to);
  return params;
}

/** The table's renderer for a refund's actions. */
function refundRowActions(basePath: string) {
  return (refund: RefundListItem) => (
    <RefundRowActions refund={refund} basePath={basePath} />
  );
}

/**
 * Every refund, newest first. `tabQuery` is the page's own query for this
 * list (`tab=all` under tabs), kept on the links the two counts make.
 */
export function RefundsList({ tabQuery }: Readonly<{ tabQuery: string }>) {
  const { basePath, can } = useBackofficeCapability();
  const pathname = usePathname();
  const canOpenUsers = can("users.read");
  const canOpenCases = can("tickets.manage");
  const refunds = useMoneyList({
    endpoint: REFUNDS_ENDPOINT,
    queryKey: REFUNDS_QUERY_KEY,
    filterKeys: FILTER_KEYS,
    schema: refundListPageSchema,
    failure: "Failed to fetch refunds",
    toRequest: refundRequest,
    rowsOf: (page) => page.refunds,
    totalOf: (page) => page.total,
    rowHref: (refund) =>
      refund.payment ? `${basePath}/payments/${refund.payment.id}` : undefined,
  });
  const { list, day } = refunds;
  const columns = useMemo(
    () => refundColumns({ basePath, canOpenUsers, canOpenCases }),
    [basePath, canOpenUsers, canOpenCases],
  );
  const filtered = refunds.filterParams.size > 0;
  const stats = refunds.page?.stats;
  const statusHref = (status: RefundStatus) => {
    const query = new URLSearchParams(tabQuery);
    query.set("status", status);
    return `${pathname}?${query}`;
  };

  return (
    <div className="space-y-4">
      {stats && (
        <StatRow columns={2}>
          <Stat
            label="Pending"
            value={stats.pendingCount}
            href={statusHref("PENDING")}
          />
          <Stat
            label="Failed"
            value={stats.failedCount}
            tone={stats.failedCount > 0 ? "critical" : "neutral"}
            href={statusHref("FAILED")}
          />
        </StatRow>
      )}
      <ResponsiveTable<RefundListItem>
        toolbar={
          <div className="flex flex-wrap items-start justify-between gap-2">
            <FilterBar
              className={TOOLBAR_FILTERS}
              search={{
                label: "Search refunds",
                placeholder: "Refund id, payment id, order id or exact email",
                value: list.q,
                onChange: list.setQ,
              }}
              selects={[
                {
                  key: "status",
                  label: "Status",
                  value: statusParam.parse(list.filters.status ?? null) ?? ALL,
                  options: STATUS_OPTIONS,
                  onChange: (value) =>
                    list.setFilter("status", value === ALL ? null : value),
                },
              ]}
              canClear={filtered}
              onClear={refunds.clear}
            >
              <DateRangeInputs
                value={day}
                onChange={(side, value) => list.setFilter(side, value)}
              />
            </FilterBar>
            <ExportCsvButton
              endpoint={REFUNDS_ENDPOINT}
              filters={refunds.filterParams}
            />
          </div>
        }
        columns={columns}
        rows={refunds.rows}
        getRowId={(refund) => refund.id}
        currentRowId={refunds.currentRowId}
        rowActions={refundRowActions(basePath)}
        isLoading={refunds.isLoading}
        error={refunds.isError}
        onRetry={() => void refunds.refetch()}
        empty={
          filtered ? (
            <NoResults onClear={refunds.clear} />
          ) : (
            <EmptyState title="No refunds yet" />
          )
        }
      />
      {refunds.total > 0 && (
        <TablePagination
          page={list.page}
          pageSize={MONEY_PAGE_SIZE}
          total={refunds.total}
          onPageChange={list.setPage}
        />
      )}
      <ShortcutsSheet
        open={refunds.helpOpen}
        onOpenChange={refunds.setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </div>
  );
}
