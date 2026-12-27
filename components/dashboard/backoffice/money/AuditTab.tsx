"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DateRangeInputs } from "@/components/dashboard/backoffice/DateRangeInputs";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar, type FilterOption } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useListParams } from "@/hooks/useListParams";
import {
  readListBody,
  targetRefSchema,
} from "@/lib/backoffice/money-list-schemas";
import type {
  OpsLogFilterOptions,
  OpsLogOperator,
  OpsLogPage,
} from "@/lib/backoffice/ops-log-types";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { OperatorTime } from "@/lib/time/operator-time";
import { toOperatorWallTime } from "@/lib/time/operator-zone";
import {
  isDateOnly,
  OPS_LOG_FILTER_KEYS,
  opsLogFiltersFrom,
  type OpsLogFilters,
  type OpsLogPreset,
} from "@/schemas/ops-log";

import { TargetCell } from "./TargetCell";

const OPS_LOG_ENDPOINT = "/api/admin/ops-actions";
const ALL = "all";
const STAFF_REFUNDS: OpsLogPreset = "staff-refunds";

/** The audit route's body; a malformed one takes the error path. */
export const opsLogPageSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      createdAt: z.string(),
      actorUserId: z.string().nullable(),
      actorName: z.string().nullable(),
      actorRole: z.string(),
      surface: z.string(),
      action: z.string(),
      targetKind: z.string(),
      targetId: z.string(),
      target: targetRefSchema.nullable(),
      reason: z.string(),
      before: z.unknown().optional(),
      after: z.unknown().optional(),
    }),
  ),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  fetchedAt: z.string(),
});
type AuditRow = z.infer<typeof opsLogPageSchema>["rows"][number];

/** The filters as the route's query, in one key order so two equal sets compare equal. */
function filterQueryOf(filters: OpsLogFilters): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of OPS_LOG_FILTER_KEYS) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  return params;
}

async function fetchPage(filterQuery: string, page: number) {
  const params = new URLSearchParams(filterQuery);
  params.set("page", String(page));
  const res = await fetch(`${OPS_LOG_ENDPOINT}?${params}`);
  return readListBody(res, opsLogPageSchema, "Failed to load the activity log");
}

/** The India day a date input shows for a filter that may be a day or an instant. */
function dayOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return isDateOnly(value) ? value : toOperatorWallTime(value).slice(0, 10);
}

/** A select's options under its "all" choice; a value the URL carries that the list lacks is still offered. */
function selectOptions(
  allLabel: string,
  options: FilterOption[],
  current: string | undefined,
): FilterOption[] {
  const known = !current || options.some((o) => o.value === current);
  return [
    { value: ALL, label: allLabel },
    ...options,
    ...(known ? [] : [{ value: current, label: current }]),
  ];
}

const asOption = (value: string): FilterOption => ({ value, label: value });

function refundActionsLine(total: number, viewerIsAdmin: boolean): string {
  const noun = total === 1 ? "refund action" : "refund actions";
  return `${total.toLocaleString("en-IN")} ${noun} by ${viewerIsAdmin ? "staff" : "you"}`;
}

function actorLine(row: AuditRow): string {
  const who = row.actorName ?? row.actorUserId ?? "Deleted user";
  return `${who} (${userRoleLabel(row.actorRole)})`;
}

const auditColumns = (basePath: string): ResponsiveColumn<AuditRow>[] => [
  {
    key: "when",
    header: "When",
    primary: true,
    className: "whitespace-nowrap",
    cell: (r) => <OperatorTime value={r.createdAt} />,
  },
  { key: "actor", header: "Who", cell: actorLine },
  { key: "action", header: "Action", cell: (r) => r.action },
  {
    key: "target",
    header: "Record",
    cell: (r) => (
      <TargetCell
        kind={r.targetKind}
        id={r.targetId}
        target={r.target}
        basePath={basePath}
      />
    ),
  },
  { key: "reason", header: "Reason", cell: (r) => r.reason },
];

/**
 * The console's audit log, newest first, with its filters and page in the URL
 * and the first page seeded by the server render. Staff see their own rows
 * only; the route enforces it too.
 */
export function AuditTab({
  initial,
  initialFilters = {},
  options,
  operators,
}: Readonly<{
  initial: OpsLogPage;
  initialFilters?: OpsLogFilters;
  /** The actions and record kinds the viewer's rows hold. */
  options: OpsLogFilterOptions;
  /** Who the actor filter can name; empty for a viewer who reads only their own rows. */
  operators: OpsLogOperator[];
}>) {
  // The read scopes by the viewer's role, not the tree: an admin in the staff tree still reads every row.
  const { role, basePath } = useBackofficeCapability();
  const viewerIsAdmin = role === "ADMIN";
  const columns = useMemo(() => auditColumns(basePath), [basePath]);
  const list = useListParams({ filterKeys: OPS_LOG_FILTER_KEYS });
  const filters = opsLogFiltersFrom((key) => list.filters[key]);
  const filterParams = filterQueryOf(filters);
  const filterQuery = filterParams.toString();
  // The server's page stands in only for the filters and page it was read with.
  const seeded =
    list.page === 1 && filterQuery === filterQueryOf(initialFilters).toString();
  const { data, isError, refetch } = useQuery({
    queryKey: ["money-audit", filterQuery, list.page],
    queryFn: () => fetchPage(filterQuery, list.page),
    initialData: seeded ? initial : undefined,
    initialDataUpdatedAt: seeded
      ? new Date(initial.fetchedAt).getTime()
      : undefined,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });

  const setFilter = (key: keyof OpsLogFilters, value: string | null) =>
    list.setFilter(key, value === ALL ? null : value);
  const presetActive = filters.preset === STAFF_REFUNDS;
  const filtered = filterParams.size > 0;
  const staffNote = viewerIsAdmin
    ? undefined
    : "You see the actions you took yourself.";

  return (
    <div className="space-y-6">
      <PageHeader
        title="Activity log"
        description={
          presetActive && data
            ? refundActionsLine(data.total, viewerIsAdmin)
            : staffNote
        }
      />
      <ResponsiveTable<AuditRow>
        toolbar={
          <div className="flex flex-wrap items-start justify-between gap-2">
            <FilterBar
              search={{
                label: "Search the activity log by record id",
                placeholder: "Record id",
                value: filters.targetId ?? "",
                onChange: (value) => setFilter("targetId", value.trim()),
              }}
              selects={[
                {
                  key: "action",
                  label: "Action",
                  value: filters.action ?? ALL,
                  options: selectOptions(
                    "All actions",
                    options.actions.map(asOption),
                    filters.action,
                  ),
                  onChange: (value) => setFilter("action", value),
                },
                {
                  key: "targetKind",
                  label: "Record kind",
                  value: filters.targetKind ?? ALL,
                  options: selectOptions(
                    "All record kinds",
                    options.targetKinds.map(asOption),
                    filters.targetKind,
                  ),
                  onChange: (value) => setFilter("targetKind", value),
                },
                ...(viewerIsAdmin
                  ? [
                      {
                        key: "actorUserId",
                        label: "Operator",
                        value: filters.actorUserId ?? ALL,
                        options: selectOptions(
                          "All operators",
                          operators.map((o) => ({
                            value: o.id,
                            label: o.name ?? o.id,
                          })),
                          filters.actorUserId,
                        ),
                        onChange: (value: string) =>
                          setFilter("actorUserId", value),
                      },
                    ]
                  : []),
              ]}
              canClear={filtered}
              onClear={list.clear}
            >
              <Button
                type="button"
                size="sm"
                variant={presetActive ? "default" : "outline"}
                aria-pressed={presetActive}
                onClick={() =>
                  setFilter("preset", presetActive ? null : STAFF_REFUNDS)
                }
              >
                Refunds by staff
              </Button>
              <DateRangeInputs
                value={{ from: dayOf(filters.since), to: dayOf(filters.until) }}
                onChange={(side, day) =>
                  setFilter(side === "from" ? "since" : "until", day)
                }
              />
            </FilterBar>
            <ExportCsvButton
              endpoint={OPS_LOG_ENDPOINT}
              filters={filterParams}
            />
          </div>
        }
        columns={columns}
        rows={data?.rows ?? []}
        getRowId={(r) => r.id}
        isLoading={!data && !isError}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState title="No actions recorded yet" />
          )
        }
      />
      {data && data.total > 0 && (
        <TablePagination
          page={list.page}
          pageSize={data.pageSize}
          total={data.total}
          onPageChange={list.setPage}
        />
      )}
    </div>
  );
}
