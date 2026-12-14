"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ReasonDialog } from "@/components/dashboard/backoffice/money/ReasonDialog";
import { useOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { AllCaughtUp } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Section } from "@/components/dashboard/Section";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  ResponsiveTable,
  useRowSelection,
} from "@/components/ui/responsive-table";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { useListParams } from "@/hooks/useListParams";
import {
  systemBacklogSchema,
  type BacklogItem,
  type BacklogQueue,
  type SystemBacklogBody,
} from "@/schemas/backoffice/system-backlog";

import {
  backlogColumns,
  BacklogRowAction,
  offersAction,
  type PendingAction,
} from "./backlog-rows";
import { EmailReplayBar } from "./EmailReplayBar";

export const SYSTEM_BACKLOG_QUERY_KEY = ["system-backlog"] as const;

async function fetchBacklog(
  queue: string | null,
  page: number,
): Promise<SystemBacklogBody> {
  const query =
    queue && page > 1
      ? `?${new URLSearchParams({ queue, page: String(page) }).toString()}`
      : "";
  const res = await fetch(`/api/admin/system-jobs/backlog${query}`);
  if (!res.ok) throw new Error("Failed to load the backlog");
  return systemBacklogSchema.parse(await res.json());
}

const replayable = (item: BacklogItem): boolean =>
  item.action?.kind === "emailRetry";

interface RowActionInput {
  canRefund: boolean;
  canRetryEmail: boolean;
  onAct: (action: PendingAction) => void;
  onSettled: () => void;
}

/** The table's renderer for the action a backlog row takes in place. */
function backlogRowAction(input: RowActionInput) {
  return (item: BacklogItem) => (
    <BacklogRowAction
      item={item}
      canRefund={input.canRefund}
      canRetryEmail={input.canRetryEmail}
      onAct={input.onAct}
      onSettled={input.onSettled}
    />
  );
}

function QueueSection({
  queue,
  pageSize,
  canRefund,
  canRetryEmail,
  onPageChange,
  onAct,
  onSettled,
  onReplayed,
}: Readonly<{
  queue: BacklogQueue;
  pageSize: number;
  canRefund: boolean;
  canRetryEmail: boolean;
  onPageChange: (page: number) => void;
  onAct: (action: PendingAction) => void;
  onSettled: () => void;
  onReplayed: (count: number) => void;
}>) {
  const { basePath } = useBackofficeCapability();
  const items = queue.items;
  // Only emails the replay route would take can be ticked, and only by a viewer who may replay.
  const replayableIds = canRetryEmail
    ? (items?.rows ?? []).filter(replayable).map((item) => item.id)
    : [];
  const selection = useRowSelection(replayableIds);
  const howToFix = queue.runbookUrl && (
    <>
      {" "}
      <a
        href={queue.runbookUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="underline underline-offset-2"
      >
        How to fix
      </a>
    </>
  );

  if (items === null) {
    return (
      <Section variant="card" title={queue.label}>
        <p role="alert" className="text-sm text-destructive">
          This queue could not be read. The others are unaffected.
        </p>
      </Section>
    );
  }

  const hasActions = items.rows.some((item) =>
    offersAction(item, canRefund, canRetryEmail),
  );
  const selectable = replayableIds.length > 0;

  return (
    <Section
      variant="card"
      title={`${queue.label} (${items.total})`}
      description={
        <>
          {queue.todo}
          {howToFix}
        </>
      }
    >
      <ResponsiveTable<BacklogItem>
        columns={backlogColumns(queue.deadline, basePath)}
        rows={items.rows}
        getRowId={(item) => item.id}
        rowActions={
          hasActions
            ? backlogRowAction({ canRefund, canRetryEmail, onAct, onSettled })
            : undefined
        }
        selectable={selectable}
        isRowSelectable={replayable}
        selectedIds={selection.selectedIds}
        allSelected={selection.allSelected}
        onToggle={selection.onToggle}
        onToggleAll={selection.onToggleAll}
        bulkBar={
          <EmailReplayBar
            selectedIds={[...selection.selectedIds]}
            onClear={selection.clear}
            onBlocked={selection.onToggle}
            onReplayed={(count) => {
              selection.clear();
              onReplayed(count);
            }}
          />
        }
      />
      {items.total > pageSize && (
        <TablePagination
          className="pt-4"
          page={items.page}
          pageSize={pageSize}
          total={items.total}
          onPageChange={onPageChange}
        />
      )}
    </Section>
  );
}

/**
 * System health's Backlog: each watched queue that holds stuck work, oldest
 * first, with the action its rows take in place. An empty queue is not shown.
 */
export function SystemBacklog() {
  const { can } = useBackofficeCapability();
  const { page, filters, setParams } = useListParams({
    filterKeys: ["queue"] as const,
  });
  const paged = filters.queue;
  const [acting, setActing] = useState<PendingAction | null>(null);
  const { toast } = useToast();
  const { data, isError, refetch } = useQuery({
    queryKey: [...SYSTEM_BACKLOG_QUERY_KEY, paged, page],
    queryFn: () => fetchBacklog(paged, page),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const door = useOpsDoor({
    success: () => acting?.success ?? "Done",
    invalidate: [SYSTEM_BACKLOG_QUERY_KEY],
    onDone: () => setActing(null),
  });

  if (!data) {
    if (isError) {
      return (
        <ErrorState
          title="The backlog could not be loaded"
          onRetry={() => void refetch()}
        />
      );
    }
    return (
      <output aria-busy="true" className="block space-y-4">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-32 rounded-xl" />
        <Skeleton className="h-32 rounded-xl" />
      </output>
    );
  }

  const shown = data.queues.filter(
    (queue) => queue.items === null || queue.items.total > 0,
  );

  return (
    <div className="space-y-4">
      {shown.length === 0 ? (
        <AllCaughtUp
          title={`All caught up: ${data.queues.length} queues checked`}
        />
      ) : (
        shown.map((queue) => (
          <QueueSection
            key={queue.key}
            queue={queue}
            pageSize={data.pageSize}
            canRefund={can("refunds.manage")}
            canRetryEmail={can("compliance.manage")}
            onPageChange={(next) =>
              setParams({ page: next, filters: { queue: queue.key } })
            }
            onAct={setActing}
            onSettled={() => void refetch()}
            onReplayed={(count) => {
              toast({
                title:
                  count === 1
                    ? "1 email queued to send again"
                    : `${count} emails queued to send again`,
              });
              void refetch();
            }}
          />
        ))
      )}
      <ReasonDialog
        open={acting !== null}
        onOpenChange={(open) => !open && setActing(null)}
        title={acting?.title ?? ""}
        description={acting?.description ?? ""}
        confirmLabel={acting?.confirmLabel ?? "Confirm"}
        pending={door.isPending}
        onConfirm={(reason) =>
          acting &&
          door.mutate({ url: acting.url, body: { ...acting.body, reason } })
        }
      />
    </div>
  );
}
