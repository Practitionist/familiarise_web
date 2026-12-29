"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { plural } from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  ListPanel,
  RowsLoading,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel } from "@/components/dashboard/Panel";
import { useToast } from "@/hooks/use-toast";
import { useListParams } from "@/hooks/useListParams";
import {
  systemBacklogSchema,
  type BacklogQueue,
  type SystemBacklogBody,
} from "@/schemas/backoffice/system-backlog";

import { BacklogRow, type PendingAction } from "./backlog-rows";
import { SendEmailsAgain } from "./SendEmailsAgain";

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

function QueuePanel({
  queue,
  pageSize,
  onPageChange,
  onAct,
  onSettled,
  onReplayed,
}: Readonly<{
  queue: BacklogQueue;
  pageSize: number;
  onPageChange: (page: number) => void;
  onAct: (action: PendingAction) => void;
  onSettled: () => void;
  onReplayed: (count: number) => void;
}>) {
  const { basePath, can } = useBackofficeCapability();
  const { items } = queue;
  if (items === null) {
    return (
      <Panel title={queue.label}>
        <p role="alert" className="p-4 text-sm text-rose-700 sm:p-5">
          This list could not be read. The others are fine.
        </p>
      </Panel>
    );
  }
  const canRetryEmail = can("compliance.manage");
  // Only emails the route would take go again, and only from a viewer who may send them.
  const replayable = canRetryEmail
    ? items.rows
        .filter((item) => item.action?.kind === "emailRetry")
        .map((item) => item.id)
    : [];
  return (
    <ListPanel
      title={
        <>
          {queue.label}{" "}
          <span className="ml-2 font-normal tabular-nums text-muted-foreground">
            {items.total}
          </span>
        </>
      }
      action={
        replayable.length > 1 && (
          <SendEmailsAgain ids={replayable} onSent={onReplayed} />
        )
      }
      filters={
        <p className="text-[13px] text-muted-foreground">
          {queue.todo}
          {queue.runbookUrl && (
            <>
              {" "}
              <a
                href={queue.runbookUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                How to fix it
              </a>
            </>
          )}
        </p>
      }
      loading={false}
      failed={false}
      onRetry={onSettled}
      isEmpty={false}
      empty={null}
      pagination={
        items.total > pageSize
          ? {
              page: items.page,
              pageSize,
              total: items.total,
              onPageChange,
            }
          : undefined
      }
    >
      {items.rows.map((item) => (
        <BacklogRow
          key={item.id}
          item={item}
          deadline={queue.deadline}
          basePath={basePath}
          canRefund={can("refunds.manage")}
          canRetryEmail={canRetryEmail}
          onAct={onAct}
          onSettled={onSettled}
        />
      ))}
    </ListPanel>
  );
}

/**
 * System health's Stuck: each watched queue that holds stuck work, oldest
 * first, with the action its rows take in place. An empty queue is not shown.
 */
export function SystemBacklog() {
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
  const door = useDoor([SYSTEM_BACKLOG_QUERY_KEY]);

  if (!data) {
    return (
      <Panel>
        {isError ? (
          <ErrorState
            title="Stuck work could not be loaded"
            onRetry={() => void refetch()}
          />
        ) : (
          <RowsLoading />
        )}
      </Panel>
    );
  }

  const shown = data.queues.filter(
    (queue) => queue.items === null || queue.items.total > 0,
  );

  return (
    <>
      {shown.length === 0 ? (
        <Panel>
          <EmptyState
            title="Nothing is stuck"
            description={`We looked at ${plural(data.queues.length, "list")}: refunds, payouts, emails and bookings that stop halfway show here.`}
          />
        </Panel>
      ) : (
        shown.map((queue) => (
          <QueuePanel
            key={queue.key}
            queue={queue}
            pageSize={data.pageSize}
            onPageChange={(next) =>
              setParams({ page: next, filters: { queue: queue.key } })
            }
            onAct={setActing}
            onSettled={() => void refetch()}
            onReplayed={(count) => {
              toast({
                title: `${plural(count, "email")} in line to go again`,
              });
              void refetch();
            }}
          />
        ))
      )}
      {acting && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setActing(null)}
          title={acting.title}
          description={acting.description}
          confirmLabel={acting.confirmLabel}
          requireReason={{}}
          onConfirm={async ({ reason }) => {
            await door(acting.url, { ...acting.body, reason }, acting.success);
          }}
        />
      )}
    </>
  );
}
