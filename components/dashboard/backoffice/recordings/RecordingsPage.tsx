"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { AllCaughtUp, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import { bookingHref } from "@/lib/backoffice/booking-href";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  DEFAULT_RECORDING_TAB,
  RECORDING_TABS,
  recordingListSchema,
  recordingState,
  recordingStateDetail,
  type RecordingListRow,
  type RecordingTab,
} from "@/lib/backoffice/recording-states";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";

import { RefusedOrphanPagesPanel } from "./RefusedOrphanPagesPanel";

const TAB_LABEL: Record<RecordingTab, string> = {
  "needs-attention": "Needs attention",
  all: "All",
};

const tabParam = z.enum(RECORDING_TABS).catch(DEFAULT_RECORDING_TAB);

/** The session a row belongs to, linked to its booking's page; an upload names its file too. */
function SessionCell({ row }: Readonly<{ row: RecordingListRow }>) {
  const { basePath } = useBackofficeCapability();
  const file = row.kind === "upload" ? row.fileName : null;
  return (
    <div className="min-w-0">
      {row.session ? (
        <Link
          href={bookingHref(basePath, row.session.id)}
          className="block text-sm font-medium text-foreground underline-offset-4 [overflow-wrap:anywhere] hover:underline"
        >
          {row.session.title}
        </Link>
      ) : (
        <span className="block text-sm font-medium">No session</span>
      )}
      <p className="text-xs text-muted-foreground">
        {row.session ? humanizeEnum(row.session.type) : "Product file"}
        {row.sessionAt && (
          <>
            {" · "}
            <OperatorTime value={row.sessionAt} />
          </>
        )}
      </p>
      {file && (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          Uploaded file: {file}
        </p>
      )}
    </div>
  );
}

function stateCell(row: RecordingListRow) {
  const detail = recordingStateDetail(row);
  return (
    <div className="min-w-0 space-y-1">
      <StatusBadge {...recordingState(row)} />
      {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
      {row.error && (
        <p className="max-w-64 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {row.error}
        </p>
      )}
    </div>
  );
}

const COLUMNS: ResponsiveColumn<RecordingListRow>[] = [
  {
    key: "session",
    header: "Session",
    primary: true,
    cell: (row) => <SessionCell row={row} />,
  },
  {
    key: "host",
    header: "Host",
    cell: (row) => (row.host ? <PersonCell person={row.host} /> : "—"),
  },
  {
    key: "recorded",
    header: "Recorded",
    className: "whitespace-nowrap",
    cell: (row) => <OperatorTime value={row.recordedAt} />,
  },
  { key: "state", header: "State", cell: stateCell },
];

/** What the server found of storage files that no recording names. */
export type OrphanFiles = "none" | "some" | "unreadable";

/**
 * Every session recording and upload as one table, read-only: what needs a
 * person first, everything on the second tab. Tab, search and page live in the URL.
 */
export function RecordingsPage({
  orphanFiles,
  canDeleteOrphans,
}: Readonly<{ orphanFiles: OrphanFiles; canDeleteOrphans: boolean }>) {
  const list = useListParams({ filterKeys: ["tab"] });
  const tab = tabParam.parse(list.filters.tab ?? DEFAULT_RECORDING_TAB);
  const request = new URLSearchParams({ tab, page: String(list.page) });
  if (list.q) request.set("q", list.q);
  const requestQuery = request.toString();

  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: ["backoffice-recordings", requestQuery],
    queryFn: async () =>
      readListBody(
        await fetch(`/api/admin/recordings?${requestQuery}`),
        recordingListSchema,
        "Failed to load recordings",
      ),
    placeholderData: keepPreviousData,
  });
  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    isPlaceholderData ? undefined : data?.total,
    data?.pageSize ?? 1,
  );
  const searched = Boolean(list.q);

  return (
    <div className="space-y-6">
      <PageHeader title="Recordings" />
      {orphanFiles === "unreadable" && (
        <p role="alert" className="text-sm text-destructive">
          Storage files with no recording could not be checked. Reload to try
          again.
        </p>
      )}
      {orphanFiles === "some" && (
        <RefusedOrphanPagesPanel canDelete={canDeleteOrphans} />
      )}
      <Tabs
        value={tab}
        onValueChange={(next) =>
          list.setFilter("tab", next === DEFAULT_RECORDING_TAB ? null : next)
        }
      >
        <TabsList aria-label="Views">
          {RECORDING_TABS.map((key) => (
            <TabsTrigger key={key} value={key}>
              {TAB_LABEL[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab} className="mt-4 space-y-4">
          <ResponsiveTable<RecordingListRow>
            toolbar={
              <FilterBar
                search={{
                  label: "Search recordings",
                  placeholder: "Booking ID, session title or host",
                  value: list.q,
                  onChange: list.setQ,
                }}
                canClear={searched}
                onClear={() => list.setQ("")}
              />
            }
            columns={COLUMNS}
            rows={data?.rows ?? []}
            getRowId={(row) => `${row.kind}:${row.id}`}
            isLoading={isPending && !data}
            error={isError && !data}
            onRetry={() => void refetch()}
            empty={
              searched || tab !== DEFAULT_RECORDING_TAB ? (
                <NoResults
                  title={
                    searched
                      ? "Nothing matches this search"
                      : "No recordings yet"
                  }
                  onClear={searched ? () => list.setQ("") : undefined}
                />
              ) : (
                <AllCaughtUp title="No recording needs attention" />
              )
            }
          />
          {/* Kept mounted on an empty page, so the list can always page back. */}
          {data && data.total > 0 && (
            <TablePagination
              page={data.page}
              pageSize={data.pageSize}
              total={data.total}
              onPageChange={list.setPage}
            />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
