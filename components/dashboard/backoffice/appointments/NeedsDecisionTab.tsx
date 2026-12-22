"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { ConfirmOutcomeDialog } from "@/components/dashboard/backoffice/money/ConfirmOutcomeDialog";
import { RereadAttendanceDialog } from "@/components/dashboard/backoffice/money/RereadAttendanceDialog";
import { SetOutcomeDialog } from "@/components/dashboard/backoffice/money/SetOutcomeDialog";
import { AllCaughtUp } from "@/components/dashboard/EmptyState";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import { useListParams, type ListSort } from "@/hooks/useListParams";
import {
  NEEDS_HUMAN_DEFAULT_SORT,
  NEEDS_HUMAN_PAGE_SIZE,
  NEEDS_HUMAN_SORT_KEYS,
  needsHumanQueueSearch,
  needsHumanPageSchema,
  type NeedsHumanItem,
  type NeedsHumanSort,
} from "@/lib/backoffice/needs-human-queue";

import { queueColumns, type ConfirmTarget } from "./needs-decision-columns";

/** The URL's sort when it names a whitelisted column; the queue's own order otherwise. */
function queueSortOf(sort: ListSort | null): NeedsHumanSort {
  const key = NEEDS_HUMAN_SORT_KEYS.find((k) => k === sort?.key);
  return key && sort ? { key, dir: sort.dir } : NEEDS_HUMAN_DEFAULT_SORT;
}

const QUEUE_KEY = ["sessions-needs-human"] as const;

async function fetchQueue(page: number, sort: NeedsHumanSort) {
  const res = await fetch(
    `/api/admin/sessions/needs-human?${needsHumanQueueSearch(page, sort)}`,
  );
  if (!res.ok) throw new Error("Failed to load");
  return needsHumanPageSchema.parse(await res.json());
}

const queueQuery = (page: number, sort: NeedsHumanSort) => ({
  queryKey: [...QUEUE_KEY, { page, sort }],
  queryFn: () => fetchQueue(page, sort),
  staleTime: 30_000,
});

/** How many sessions wait on a decision: the queue's own total, so the tab's count is its list. */
export function useNeedsDecisionCount(enabled: boolean): number | undefined {
  const first = useQuery({
    ...queueQuery(1, NEEDS_HUMAN_DEFAULT_SORT),
    enabled,
  });
  return first.data?.total;
}

/**
 * The sessions only a person can decide, longest waiting first, each with its
 * decisions on the row. Page and order live in the URL; a row opens its booking.
 */
export function NeedsDecisionTab({
  bookingHref,
}: Readonly<{ bookingHref: (appointmentId: string) => string }>) {
  const router = useRouter();
  const list = useListParams();
  const { page, setPage } = list;
  const sort = queueSortOf(list.sort);
  const [target, setTarget] = useState<NeedsHumanItem | null>(null);
  const [rereadTarget, setRereadTarget] = useState<NeedsHumanItem | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(
    null,
  );
  const [cursor, setCursor] = useState(-1);

  const queue = useQuery({
    ...queueQuery(page, sort),
    placeholderData: keepPreviousData,
  });
  const rows = queue.data?.items ?? [];
  const total = queue.data?.total ?? 0;
  // A decision can empty the last page; step back to the page that still exists.
  usePageWithinTotal(
    page,
    setPage,
    queue.isPlaceholderData || !queue.data ? undefined : total,
    NEEDS_HUMAN_PAGE_SIZE,
  );

  const index = Math.min(cursor, rows.length - 1);
  useListKeyboardNav({
    count: rows.length,
    index,
    onMove: setCursor,
    onOpen: (at) => router.push(bookingHref(rows[at].appointmentId)),
    resetKey: listViewKey(list),
  });
  const cursorRow = index >= 0 ? rows[index] : undefined;

  const columns = useMemo(
    () =>
      queueColumns({
        onSetOutcome: setTarget,
        onReread: setRereadTarget,
        onConfirm: setConfirmTarget,
      }),
    [],
  );

  return (
    <div className="space-y-4">
      <ResponsiveTable<NeedsHumanItem>
        columns={columns}
        rows={rows}
        getRowId={(s) => s.id}
        getRowHref={(s) => bookingHref(s.appointmentId)}
        currentRowId={cursorRow?.id ?? null}
        isLoading={queue.isLoading && !queue.data}
        error={queue.error && !queue.data ? queue.error : undefined}
        onRetry={() => void queue.refetch()}
        sort={sort}
        onSortChange={(next) => list.setSort(next)}
        empty={<AllCaughtUp title="No session is waiting on a decision" />}
      />
      {total > NEEDS_HUMAN_PAGE_SIZE && (
        <TablePagination
          page={page}
          pageSize={NEEDS_HUMAN_PAGE_SIZE}
          total={total}
          onPageChange={setPage}
        />
      )}
      {target && (
        <SetOutcomeDialog
          key={target.id}
          occurrenceId={target.id}
          isGroupSession={
            target.booking.type === "CLASS" || target.booking.type === "WEBINAR"
          }
          initial={target.outcome ?? "INCONCLUSIVE"}
          invalidate={[QUEUE_KEY, ["booking-ops"]]}
          onClose={() => setTarget(null)}
        />
      )}
      {rereadTarget && (
        <RereadAttendanceDialog
          key={rereadTarget.id}
          occurrenceId={rereadTarget.id}
          invalidate={[QUEUE_KEY]}
          onClose={() => setRereadTarget(null)}
        />
      )}
      {confirmTarget && (
        <ConfirmOutcomeDialog
          key={confirmTarget.id}
          occurrenceId={confirmTarget.id}
          outcome={confirmTarget.outcome}
          session={confirmTarget.session}
          invalidate={[QUEUE_KEY, ["booking-ops"]]}
          onClose={() => setConfirmTarget(null)}
        />
      )}
    </div>
  );
}
