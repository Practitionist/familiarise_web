"use client";

import { Check, X } from "lucide-react";
import { useMemo, useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DateRangeInputs } from "@/components/dashboard/backoffice/DateRangeInputs";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import { AllCaughtUp, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar, TOOLBAR_FILTERS } from "@/components/dashboard/FilterBar";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import {
  payoutListPageSchema,
  type PayoutListItem,
} from "@/lib/backoffice/money-list-schemas";
import {
  DEFAULT_PAYOUT_GROUP,
  PAYOUT_GROUP_LABEL,
  PAYOUT_STATUS_GROUPS,
  type PayoutStatusGroup,
} from "@/lib/backoffice/payout-status-groups";

import { payoutColumns } from "./payout-columns";
import {
  PayoutDecisionDialog,
  type DecidingPayout,
} from "./PayoutDecisionDialog";

const PAYOUTS_ENDPOINT = "/api/admin/payouts";
const QUERY_KEY = "operator-payouts";
const ALL = "all";
const INSTANT = "instant";
const FILTER_KEYS = ["status", "kind"] as const;

const groupParam = z.enum(PAYOUT_STATUS_GROUPS).nullable().catch(null);

const STATUS_OPTIONS = [
  ...PAYOUT_STATUS_GROUPS.map((group) => ({
    value: group,
    label: PAYOUT_GROUP_LABEL[group],
  })),
  { value: ALL, label: "All statuses" },
];
const KIND_OPTIONS = [
  { value: ALL, label: "All payouts" },
  { value: INSTANT, label: "Instant only" },
];

/** The status the URL names: none is the default view, `all` every status. */
function statusOf(raw: string | null): PayoutStatusGroup | typeof ALL {
  if (raw === ALL) return ALL;
  return groupParam.parse(raw) ?? DEFAULT_PAYOUT_GROUP;
}

/** The list endpoint's filters for what the URL holds; the CSV export sends the same. */
function payoutRequest(
  list: MoneyListParams,
  day: ListDateRange,
): URLSearchParams {
  const status = statusOf(list.filters.status ?? null);
  const params = new URLSearchParams();
  if (status !== ALL) params.set("group", status);
  if (list.filters.kind === INSTANT) params.set("kind", "INSTANT");
  if (list.q) params.set("search", list.q);
  if (day.from) params.set("from", day.from);
  if (day.to) params.set("to", day.to);
  return params;
}

/** The endpoint pages by offset. */
const payoutPaging = (page: number): Record<string, string> => ({
  limit: String(MONEY_PAGE_SIZE),
  offset: String((page - 1) * MONEY_PAGE_SIZE),
});

// A payout has no page of its own.
const noRowHref = () => undefined;

/** Approve and Reject on a payout waiting for approval; built once so the table never remounts them. */
function decisionActions(onDecide: (deciding: DecidingPayout) => void) {
  return function PayoutActions(payout: PayoutListItem) {
    if (payout.status !== "PENDING") return null;
    return (
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => onDecide({ payout, decision: "approve" })}
        >
          <Check className="mr-1 h-4 w-4" aria-hidden />
          Approve
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => onDecide({ payout, decision: "reject" })}
        >
          <X className="mr-1 h-4 w-4" aria-hidden />
          Reject
        </Button>
      </div>
    );
  };
}

/**
 * Expert payouts by what an operator acts on. The list opens on the payouts
 * waiting for approval, the set the Payouts badge counts; a viewer who may
 * manage payouts approves or rejects each from its row.
 */
export function PayoutsList({
  livePayoutsEnabled,
}: Readonly<{ livePayoutsEnabled: boolean }>) {
  const { basePath, can } = useBackofficeCapability();
  const canOpenUsers = can("users.read");
  const canManage = can("payouts.manage");
  const [deciding, setDeciding] = useState<DecidingPayout | null>(null);
  const payouts = useMoneyList({
    endpoint: PAYOUTS_ENDPOINT,
    queryKey: QUERY_KEY,
    filterKeys: FILTER_KEYS,
    schema: payoutListPageSchema,
    failure: "Failed to fetch payouts",
    toRequest: payoutRequest,
    toPaging: payoutPaging,
    rowsOf: (page) => page.payouts,
    totalOf: (page) => page.pagination.total,
    rowHref: noRowHref,
  });
  const { list, day } = payouts;
  const columns = useMemo(
    () => payoutColumns({ basePath, canOpenUsers }),
    [basePath, canOpenUsers],
  );
  const rowActions = useMemo(() => decisionActions(setDeciding), []);
  const status = statusOf(list.filters.status ?? null);
  const instantOnly = list.filters.kind === INSTANT;
  const filtered =
    status !== DEFAULT_PAYOUT_GROUP ||
    instantOnly ||
    Boolean(list.q || day.from || day.to);

  return (
    <div className="space-y-4">
      <ResponsiveTable<PayoutListItem>
        toolbar={
          <div className="flex flex-wrap items-start justify-between gap-2">
            <FilterBar
              className={TOOLBAR_FILTERS}
              search={{
                label: "Search payouts",
                placeholder: "Id, bank reference, expert",
                value: list.q,
                onChange: list.setQ,
              }}
              selects={[
                {
                  key: "status",
                  label: "Status",
                  value: status,
                  options: STATUS_OPTIONS,
                  onChange: (value) =>
                    list.setFilter(
                      "status",
                      value === DEFAULT_PAYOUT_GROUP ? null : value,
                    ),
                },
                {
                  key: "kind",
                  label: "Kind",
                  value: instantOnly ? INSTANT : ALL,
                  options: KIND_OPTIONS,
                  onChange: (value) =>
                    list.setFilter("kind", value === INSTANT ? INSTANT : null),
                },
              ]}
              canClear={filtered}
              onClear={payouts.clear}
            >
              <DateRangeInputs
                value={day}
                onChange={(side, value) => list.setFilter(side, value)}
              />
            </FilterBar>
            <ExportCsvButton
              endpoint={PAYOUTS_ENDPOINT}
              filters={payouts.filterParams}
            />
          </div>
        }
        columns={columns}
        rows={payouts.rows}
        getRowId={(payout) => payout.id}
        rowActions={canManage ? rowActions : undefined}
        isLoading={payouts.isLoading}
        error={payouts.isError}
        onRetry={() => void payouts.refetch()}
        empty={
          filtered ? (
            <NoResults onClear={payouts.clear} />
          ) : (
            <AllCaughtUp title="No payouts waiting for approval" />
          )
        }
      />
      {payouts.total > 0 && (
        <TablePagination
          page={list.page}
          pageSize={MONEY_PAGE_SIZE}
          total={payouts.total}
          onPageChange={list.setPage}
        />
      )}
      {deciding && (
        <PayoutDecisionDialog
          key={`${deciding.decision}-${deciding.payout.id}`}
          deciding={deciding}
          livePayoutsEnabled={livePayoutsEnabled}
          invalidate={[QUERY_KEY]}
          onClose={() => setDeciding(null)}
        />
      )}
    </div>
  );
}
