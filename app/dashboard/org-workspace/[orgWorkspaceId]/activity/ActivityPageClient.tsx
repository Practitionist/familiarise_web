"use client";

/**
 * Cross-org audit feed. Operators with 3+ orgs need one place to see
 * "what changed across my portfolio in the last week" without clicking
 * into each org's /audit tab. Read-only timeline; per-org audit lives
 * at /dashboard/organization/[orgId]/audit and supports rich filters
 * for compliance review.
 *
 * Pagination: cursor-based, 50/page. The same Load-more pattern used
 * elsewhere in the codebase keeps the bundle lean (no infinite-scroll
 * libraries).
 *
 * Client half of the split page. The server `page.tsx` SSR-prefetches the
 * FIRST page (cursor=null) under ["org-workspace-activity", orgWorkspaceId]
 * via prefetchInfiniteQuery; the useInfiniteQuery below hydrates from that
 * cache and drives Load-more client-side.
 */

import { useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import Link from "next/link";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Note } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { Button } from "@/components/ui/button";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import type { OrgAuditCategory } from "@prisma/client";
import { ORG_AUDIT_CATEGORY_LABEL } from "@/lib/labels/org-labels";

interface ActivityRow {
  id: string;
  organizationId: string;
  organizationName: string | null;
  organizationSlug: string | null;
  category: OrgAuditCategory;
  action: string;
  description: string;
  createdAt: string;
  actorName: string | null;
}

interface ActivityOrgOption {
  id: string;
  name: string;
}

interface ActivityResponse {
  data: ActivityRow[];
  organizations?: ActivityOrgOption[];
  pagination: {
    hasMore: boolean;
    nextCursor: string | null;
    limit: number;
  };
}

/** A 401/403 means access was withdrawn: the loaded feed must not stay on screen. */
class ActivityRefusedError extends Error {}

async function fetchActivity(
  orgWorkspaceId: string,
  cursor: string | null,
  orgFilter: string,
  categoryFilter: string,
): Promise<ActivityResponse> {
  const url = new URL(
    `/api/org-workspace/${orgWorkspaceId}/activity`,
    window.location.origin,
  );
  if (cursor) url.searchParams.set("cursor", cursor);
  if (orgFilter !== "all") url.searchParams.set("organizationId", orgFilter);
  if (categoryFilter !== "all")
    url.searchParams.set("category", categoryFilter);
  const res = await fetch(url.toString());
  if (res.status === 401 || res.status === 403) {
    throw new ActivityRefusedError("Activity is not available");
  }
  if (!res.ok) throw new Error("Failed to load activity");
  return res.json();
}

/** Rows in order, under the reader's own day. */
function byDay(rows: ActivityRow[], zone: string) {
  const day = (at: string | Date) =>
    formatInViewerZone(at, zone, "d MMMM yyyy");
  const now = new Date();
  const today = day(now);
  const yesterday = day(new Date(now.getTime() - 86_400_000));
  const days: { label: string; rows: ActivityRow[] }[] = [];
  for (const row of rows) {
    const date = day(row.createdAt);
    let label = date;
    if (date === today) label = "Today";
    else if (date === yesterday) label = "Yesterday";
    const last = days.at(-1);
    if (last?.label === label) last.rows.push(row);
    else days.push({ label, rows: [row] });
  }
  return days;
}

export function ActivityPageClient({
  orgWorkspaceId,
}: Readonly<{
  orgWorkspaceId: string;
}>) {
  const { zone } = useViewerZone();
  const [orgFilter, setOrgFilter] = useState<string>("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");

  const query = useInfiniteQuery({
    queryKey: [
      "org-workspace-activity",
      orgWorkspaceId,
      orgFilter,
      categoryFilter,
    ],
    queryFn: ({ pageParam }) =>
      fetchActivity(
        orgWorkspaceId,
        pageParam as string | null,
        orgFilter,
        categoryFilter,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.pagination.hasMore ? lastPage.pagination.nextCursor : undefined,
  });

  const rows = useMemo(
    () => query.data?.pages.flatMap((p) => p.data) ?? [],
    [query.data],
  );

  const orgOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const org of query.data?.pages[0]?.organizations ?? []) {
      seen.set(org.id, org.name);
    }
    for (const r of rows) {
      if (r.organizationId && !seen.has(r.organizationId)) {
        seen.set(r.organizationId, r.organizationName ?? r.organizationId);
      }
    }
    return [
      { value: "all", label: "All organisations" },
      ...Array.from(seen.entries()).map(([value, label]) => ({ value, label })),
    ];
  }, [query.data, rows]);

  const categoryOptions = useMemo(
    () => [
      { value: "all", label: "Everything" },
      ...Object.entries(ORG_AUDIT_CATEGORY_LABEL).map(([value, label]) => ({
        value,
        label,
      })),
    ],
    [],
  );

  const filteredRows = useMemo(
    () =>
      rows.filter(
        (r) =>
          (orgFilter === "all" || r.organizationId === orgFilter) &&
          (categoryFilter === "all" || r.category === categoryFilter),
      ),
    [rows, orgFilter, categoryFilter],
  );

  const hasActiveFilters = orgFilter !== "all" || categoryFilter !== "all";
  const refused = query.error instanceof ActivityRefusedError;

  const clear = () => {
    setOrgFilter("all");
    setCategoryFilter("all");
  };

  const feed = () => {
    if (query.isError && (!query.data || refused)) {
      return (
        <ErrorState
          title="We couldn’t load activity"
          description="This doesn’t mean nothing happened. Check your connection and try again."
          onRetry={() => void query.refetch()}
        />
      );
    }
    if (query.isLoading) return <PanelSkeleton />;
    if (filteredRows.length === 0) {
      return hasActiveFilters ? (
        <NoResults onClear={clear} />
      ) : (
        <EmptyState
          className="px-5"
          title="Nothing yet"
          description="Changes in the organisations you own show here."
        />
      );
    }
    return byDay(filteredRows, zone).map((day) => (
      <section key={day.label} aria-label={day.label}>
        <h2 className="border-b border-border bg-muted/50 px-4 py-2 text-[13px] font-medium text-muted-foreground sm:px-5">
          {day.label}
        </h2>
        <PanelRows className="border-b border-border last:border-b-0">
          {day.rows.map((r) => (
            <PanelRow
              key={r.id}
              title={<span className="font-normal">{r.description}</span>}
              detail={
                <>
                  <Link
                    href={`/dashboard/organization/${r.organizationId}/audit`}
                    className="underline-offset-4 hover:underline"
                  >
                    {r.organizationName ?? "Organisation"}
                  </Link>
                  {` · ${formatInViewerZone(r.createdAt, zone, "h:mm a")}`}
                  {r.actorName && ` · by ${r.actorName}`}
                </>
              }
            />
          ))}
        </PanelRows>
      </section>
    ));
  };

  return (
    <>
      <DashboardHeader
        title="Activity"
        description="What changed in the organisations you own."
      />
      <DashboardContent>
        {query.isRefetchError && !refused && (
          <Note
            action={
              <Button
                variant="outline"
                className="min-h-10 bg-background"
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                Try again
              </Button>
            }
          >
            We couldn’t refresh this. You’re seeing what loaded last.
          </Note>
        )}
        <Panel>
          <FilterBar
            className="border-b border-border px-4 py-3 sm:px-5 [&_button]:min-h-10"
            selects={[
              {
                key: "organization",
                label: "Organisation",
                value: orgFilter,
                options: orgOptions,
                onChange: setOrgFilter,
              },
              {
                key: "category",
                label: "About",
                value: categoryFilter,
                options: categoryOptions,
                onChange: setCategoryFilter,
              },
            ]}
            canClear={hasActiveFilters}
            onClear={clear}
          />
          {feed()}
          {query.hasNextPage && !refused && (
            <div className="flex flex-col items-center gap-2 border-t border-border p-3">
              {query.isFetchNextPageError && (
                <p role="alert" className="text-sm text-destructive">
                  We couldn’t load more.
                </p>
              )}
              <Button
                variant="outline"
                className="min-h-10"
                disabled={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {query.isFetchingNextPage ? "Loading…" : "Show more"}
              </Button>
            </div>
          )}
        </Panel>
      </DashboardContent>
    </>
  );
}
