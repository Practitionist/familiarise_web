"use client";

import { useMemo, useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DateRangeInputs } from "@/components/dashboard/backoffice/DateRangeInputs";
import { disputeColumns } from "@/components/dashboard/backoffice/disputes/dispute-columns";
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
import { AllCaughtUp, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar, TOOLBAR_FILTERS } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import {
  DISPUTE_STATE_BADGE,
  DISPUTE_STATES,
  DISPUTE_VIEWS,
  OPEN_DISPUTES_VIEW,
} from "@/lib/backoffice/dispute-states";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import {
  disputeListPageSchema,
  type DisputeListItem,
} from "@/lib/backoffice/money-list-schemas";

const DISPUTES_ENDPOINT = "/api/admin/disputes";
const ALL = "all";
const FILTER_KEYS = ["state"] as const;

/** The URL's `state`: absent is the open set the Disputes badge counts, `all` is every dispute. */
const stateParam = z
  .enum([...DISPUTE_VIEWS, ALL])
  .nullable()
  .transform((value) => value ?? OPEN_DISPUTES_VIEW)
  .catch(OPEN_DISPUTES_VIEW);

const STATE_OPTIONS = [
  { value: OPEN_DISPUTES_VIEW, label: "Open" },
  ...DISPUTE_STATES.map((state) => ({
    value: state,
    label: DISPUTE_STATE_BADGE[state].label,
  })),
  { value: ALL, label: "All" },
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next dispute" },
  { keys: "k", does: "Previous dispute" },
  { keys: "Enter", does: "Open the dispute" },
  { keys: "?", does: "Show this list" },
];

/** The list endpoint's filters for what the URL holds; the CSV export sends the same. */
function disputeRequest(
  list: MoneyListParams,
  day: ListDateRange,
): URLSearchParams {
  const state = stateParam.parse(list.filters.state ?? null);
  const params = new URLSearchParams();
  if (state !== ALL) params.set("state", state);
  if (list.q) params.set("search", list.q);
  if (day.from) params.set("from", day.from);
  if (day.to) params.set("to", day.to);
  return params;
}

const dueLine = (count: number) =>
  count === 1
    ? "1 dispute needs a response this week"
    : `${count} disputes need a response this week`;

/** Disputes, soonest response deadline first; each row opens the dispute's own page. */
export function DisputesPage() {
  const { basePath, can } = useBackofficeCapability();
  const canOpenUsers = can("users.read");
  // Read once per mount, so every row's days left is counted from one instant.
  const [now] = useState(() => Date.now());
  const disputeHref = (dispute: DisputeListItem) =>
    `${basePath}/disputes/${dispute.id}`;
  const disputes = useMoneyList({
    endpoint: DISPUTES_ENDPOINT,
    queryKey: "admin-disputes",
    filterKeys: FILTER_KEYS,
    schema: disputeListPageSchema,
    failure: "Failed to fetch disputes",
    toRequest: disputeRequest,
    rowsOf: (page) => page.disputes,
    totalOf: (page) => page.total,
    rowHref: disputeHref,
  });
  const { list, day } = disputes;
  const state = stateParam.parse(list.filters.state ?? null);
  const columns = useMemo(
    () => disputeColumns({ basePath, canOpenUsers, now }),
    [basePath, canOpenUsers, now],
  );
  const filtered =
    state !== OPEN_DISPUTES_VIEW ||
    Boolean(list.q) ||
    Boolean(day.from) ||
    Boolean(day.to);
  const dueThisWeek = disputes.page?.dueThisWeek ?? 0;

  return (
    <div className="space-y-6">
      <PageHeader title="Disputes" />
      {dueThisWeek > 0 && (
        <p className="text-sm font-medium text-foreground">
          {dueLine(dueThisWeek)}
        </p>
      )}
      <div className="space-y-4">
        <ResponsiveTable<DisputeListItem>
          toolbar={
            <div className="flex flex-wrap items-start justify-between gap-2">
              <FilterBar
                className={TOOLBAR_FILTERS}
                search={{
                  label: "Search disputes",
                  // A viewer who is not sent payer emails cannot search by them.
                  placeholder: can("disputes.manage")
                    ? "Dispute id, payment id or exact email"
                    : "Dispute id or payment id",
                  value: list.q,
                  onChange: list.setQ,
                }}
                selects={[
                  {
                    key: "state",
                    label: "State",
                    value: state,
                    options: STATE_OPTIONS,
                    onChange: (value) =>
                      list.setFilter(
                        "state",
                        value === OPEN_DISPUTES_VIEW ? null : value,
                      ),
                  },
                ]}
                canClear={filtered}
                onClear={disputes.clear}
              >
                <DateRangeInputs
                  value={day}
                  onChange={(side, value) => list.setFilter(side, value)}
                />
              </FilterBar>
              <ExportCsvButton
                endpoint={DISPUTES_ENDPOINT}
                filters={disputes.filterParams}
              />
            </div>
          }
          columns={columns}
          rows={disputes.rows}
          getRowId={(dispute) => dispute.id}
          getRowHref={disputeHref}
          currentRowId={disputes.currentRowId}
          isLoading={disputes.isLoading}
          error={disputes.isError}
          onRetry={() => void disputes.refetch()}
          empty={
            filtered ? <NoResults onClear={disputes.clear} /> : <AllCaughtUp />
          }
        />
        {disputes.total > 0 && (
          <TablePagination
            page={list.page}
            pageSize={MONEY_PAGE_SIZE}
            total={disputes.total}
            onPageChange={list.setPage}
          />
        )}
      </div>
      <ShortcutsSheet
        open={disputes.helpOpen}
        onOpenChange={disputes.setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </div>
  );
}
