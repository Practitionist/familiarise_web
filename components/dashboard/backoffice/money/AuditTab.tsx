"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  Lines,
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar, type FilterOption } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useListParams } from "@/hooks/useListParams";
import { bookingHref } from "@/lib/backoffice/booking-href";
import {
  readListBody,
  targetRefSchema,
} from "@/lib/backoffice/money-list-schemas";
import type {
  OpsLogFilterOptions,
  OpsLogOperator,
  OpsLogPage,
} from "@/lib/backoffice/ops-log-types";
import {
  actionWords,
  changesOf,
  recordKindWords,
} from "@/lib/backoffice/ops-log-words";
import { formatPerson } from "@/lib/backoffice/person";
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

import { ActivityLogTabs } from "./ActivityLogTabs";
import { DayFilter, ListTools, RowButton, rupees, When } from "./money-parts";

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
  refundPaise: z.number().nullable(),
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
  return readListBody(
    res,
    opsLogPageSchema,
    "The activity log could not be loaded",
  );
}

/** The India day a date input shows for a filter that may be a day or an instant. */
function dayOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return isDateOnly(value) ? value : toOperatorWallTime(value).slice(0, 10);
}

/** A select's options in words, by those words, under its "all" choice; a value the URL carries that the list lacks is still offered. */
function selectOptions(
  allLabel: string,
  values: readonly string[],
  current: string | undefined,
  words: (value: string) => string,
): FilterOption[] {
  const all =
    current && !values.includes(current) ? [...values, current] : values;
  return [
    { value: ALL, label: allLabel },
    ...all
      .map((value) => ({ value, label: words(value) }))
      .toSorted((a, b) => a.label.localeCompare(b.label)),
  ];
}

function refundActionsLine(
  { total, refundPaise }: z.infer<typeof opsLogPageSchema>,
  viewerIsAdmin: boolean,
): string {
  // A waived charge is listed and counted with them: money given up, which sends nothing back.
  const noun =
    total === 1 ? "refund or waiver action" : "refund or waiver actions";
  const line = `${total.toLocaleString("en-IN")} ${noun} by ${viewerIsAdmin ? "staff" : "you"}`;
  return refundPaise === null ? line : `${line}, ${rupees(refundPaise)} in all`;
}

function actorLine(row: AuditRow): string {
  const who = row.actorName ?? row.actorUserId ?? "A removed user";
  return `${who} (${userRoleLabel(row.actorRole)})`;
}

/** What an action was about: its person and booking, else the kind of record. */
function recordLine(row: AuditRow): string {
  const { target, targetKind } = row;
  const names = [
    target?.person && formatPerson(target.person).primary,
    target?.booking?.title,
  ].filter(Boolean);
  return names.length > 0 ? names.join(", ") : recordKindWords(targetKind);
}

/** One action in full: who, when, why, and each value it changed. */
function ActionDrawer({
  row,
  onClose,
}: Readonly<{ row: AuditRow; onClose: () => void }>) {
  const { basePath, can } = useBackofficeCapability();
  const changes = changesOf(row.before, row.after);
  const { person, booking } = row.target ?? { person: null, booking: null };
  const link = "font-medium underline underline-offset-4";
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-lg">
        <SheetHeader className="space-y-1 border-b border-border px-5 py-4 text-left">
          <SheetTitle>{actionWords(row.action)}</SheetTitle>
          <SheetDescription>
            {actorLine(row)}, <OperatorTime value={row.createdAt} />
          </SheetDescription>
        </SheetHeader>
        <Lines
          items={[
            ["Why", row.reason],
            person !== null && [
              "Person",
              person.id && can("users.read") ? (
                <Link
                  key="person"
                  href={`${basePath}/users/${encodeURIComponent(person.id)}`}
                  className={link}
                >
                  {formatPerson(person).primary}
                </Link>
              ) : (
                formatPerson(person).primary
              ),
            ],
            booking !== null && [
              "Booking",
              <Link
                key="booking"
                href={bookingHref(basePath, booking.id)}
                className={link}
              >
                {booking.title}
              </Link>,
            ],
            ["About", recordKindWords(row.targetKind)],
            [
              "Its number",
              <CopyId key="id" value={row.targetId} label="record number" />,
            ],
            [
              "Name of the action",
              <span key="action" className="font-mono text-xs">
                {row.action}
              </span>,
            ],
          ]}
        />
        <h3 className="border-y border-border bg-muted/50 px-4 py-1.5 text-[13px] font-medium text-muted-foreground sm:px-5">
          What changed
        </h3>
        {changes.length > 0 ? (
          <Lines
            items={changes.map((change) => [
              change.label,
              change.after ?? "Not recorded",
              change.before !== null &&
                change.before !== change.after &&
                `It was ${change.before}`,
            ])}
          />
        ) : (
          <p className="px-4 py-4 text-sm text-muted-foreground sm:px-5">
            No values were written down for this one.
          </p>
        )}
      </SheetContent>
    </Sheet>
  );
}

/**
 * The activity log, newest first, with its filters and page in the URL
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
  const { role } = useBackofficeCapability();
  const viewerIsAdmin = role === "ADMIN";
  const [reading, setReading] = useState<AuditRow | null>(null);
  const list = useListParams({ filterKeys: OPS_LOG_FILTER_KEYS });
  const filters = opsLogFiltersFrom((key) => list.filters[key]);
  const filterParams = filterQueryOf(filters);
  const filterQuery = filterParams.toString();
  // The server's page stands in only for the filters and page it was read with.
  const seeded =
    list.page === 1 && filterQuery === filterQueryOf(initialFilters).toString();
  const { data, isError, isPlaceholderData, refetch } = useQuery({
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
  const aboutLog = viewerIsAdmin
    ? "Everything the team did here, newest first. Nothing in it can be changed."
    : "Everything you did here, newest first. Nothing in it can be changed.";
  const operatorName = new Map(operators.map((o) => [o.id, o.name ?? o.id]));

  const rows = data?.rows ?? [];

  return (
    <>
      <PageHeader
        title="Activity log"
        description={
          presetActive && data
            ? refundActionsLine(data, viewerIsAdmin)
            : aboutLog
        }
      />
      <ActivityLogTabs current="done" />
      <ListPanel
        filters={
          <ListTools
            filters={
              <FilterBar
                search={{
                  label: "Search by a record’s number",
                  placeholder: "A record’s whole number",
                  value: filters.targetId ?? "",
                  onChange: (value) => setFilter("targetId", value.trim()),
                }}
                selects={[
                  {
                    key: "action",
                    label: "What was done",
                    value: filters.action ?? ALL,
                    options: selectOptions(
                      "Anything done",
                      options.actions,
                      filters.action,
                      actionWords,
                    ),
                    onChange: (value) => setFilter("action", value),
                  },
                  {
                    key: "targetKind",
                    label: "About",
                    value: filters.targetKind ?? ALL,
                    options: selectOptions(
                      "About anything",
                      options.targetKinds,
                      filters.targetKind,
                      recordKindWords,
                    ),
                    onChange: (value) => setFilter("targetKind", value),
                  },
                  ...(viewerIsAdmin
                    ? [
                        {
                          key: "actorUserId",
                          label: "By",
                          value: filters.actorUserId ?? ALL,
                          options: selectOptions(
                            "By anyone",
                            operators.map((o) => o.id),
                            filters.actorUserId,
                            (id) => operatorName.get(id) ?? id,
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
                  variant={presetActive ? "default" : "outline"}
                  aria-pressed={presetActive}
                  onClick={() =>
                    setFilter("preset", presetActive ? null : STAFF_REFUNDS)
                  }
                >
                  Refunds by staff
                </Button>
                <DayFilter
                  day={{ from: dayOf(filters.since), to: dayOf(filters.until) }}
                  onChange={({ from, to }) =>
                    list.setParams({ filters: { since: from, until: to } })
                  }
                />
              </FilterBar>
            }
            download={
              <ExportCsvButton
                endpoint={OPS_LOG_ENDPOINT}
                filters={filterParams}
              />
            }
          />
        }
        loading={!data && !isError}
        failed={isError && !data}
        onRetry={() => void refetch()}
        errorTitle="The activity log could not be loaded"
        isEmpty={rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState title="Nothing has been done yet" />
          )
        }
        stale={isPlaceholderData}
        pagination={
          data && {
            page: list.page,
            pageSize: data.pageSize,
            total: data.total,
            onPageChange: list.setPage,
          }
        }
      >
        {rows.map((row) => (
          <ListRow
            roomy
            key={row.id}
            lead={<When at={row.createdAt} />}
            title={
              <RowButton onClick={() => setReading(row)}>
                {actionWords(row.action)}
              </RowButton>
            }
            detail={
              <>
                <span className="block">
                  {actorLine(row)} · {recordLine(row)}
                </span>
                <span className="block">“{row.reason}”</span>
              </>
            }
          />
        ))}
      </ListPanel>
      {reading && (
        <ActionDrawer row={reading} onClose={() => setReading(null)} />
      )}
    </>
  );
}
