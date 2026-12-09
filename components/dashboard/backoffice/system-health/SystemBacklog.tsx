"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { ReasonDialog } from "@/components/dashboard/backoffice/money/ReasonDialog";
import { useOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ParkedCaptureRefundButton } from "@/components/dashboard/backoffice/ParkedCaptureRefundButton";
import { AllCaughtUp } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Section } from "@/components/dashboard/Section";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { Skeleton } from "@/components/ui/skeleton";
import { useListParams } from "@/hooks/useListParams";
import {
  systemBacklogSchema,
  type BacklogItem,
  type BacklogQueue,
  type SystemBacklogBody,
} from "@/schemas/backoffice/system-backlog";

export const SYSTEM_BACKLOG_QUERY_KEY = ["system-backlog"] as const;

const MINUTE_MS = 60_000;

function age(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / MINUTE_MS));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

function due(ms: number, deadline: boolean): string {
  if (!deadline) return age(ms);
  return ms < 0 ? `due in ${age(-ms)}` : `overdue by ${age(ms)}`;
}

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

/** A row action that asks for a reason and posts to an audited route. */
interface PendingAction {
  title: string;
  description: string;
  confirmLabel: string;
  success: string;
  url: string;
  body: Record<string, unknown>;
}

const requeueAction = (webhookEventId: string): PendingAction => ({
  title: "Requeue this event",
  description: "Puts the event back in line for the next retry run.",
  confirmLabel: "Requeue",
  success: "Event requeued",
  url: `/api/admin/webhook-events/${encodeURIComponent(webhookEventId)}/requeue`,
  body: {},
});

const emailRetryAction = (emailId: string): PendingAction => ({
  title: "Send this email again",
  description: "The email is sent again exactly as it was written.",
  confirmLabel: "Retry",
  success: "Email queued to send again",
  url: "/api/admin/failed-emails",
  body: { ids: [emailId] },
});

function QueueSection({
  queue,
  pageSize,
  canRefund,
  canRetryEmail,
  onPageChange,
  onAct,
  onSettled,
}: Readonly<{
  queue: BacklogQueue;
  pageSize: number;
  canRefund: boolean;
  canRetryEmail: boolean;
  onPageChange: (page: number) => void;
  onAct: (action: PendingAction) => void;
  onSettled: () => void;
}>) {
  const { basePath } = useBackofficeCapability();
  const items = queue.items;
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

  const actionFor = (item: BacklogItem) => {
    const action = item.action;
    if (!action) return null;
    if (action.kind === "parkedCaptureRefund") {
      return canRefund ? (
        <ParkedCaptureRefundButton action={action} onSettled={onSettled} />
      ) : null;
    }
    if (action.kind === "webhookRequeue") {
      return (
        <Button
          size="sm"
          variant="outline"
          onClick={() => onAct(requeueAction(action.webhookEventId))}
        >
          Requeue
        </Button>
      );
    }
    return canRetryEmail ? (
      <Button
        size="sm"
        variant="outline"
        onClick={() => onAct(emailRetryAction(action.emailId))}
      >
        Retry
      </Button>
    ) : null;
  };

  const columns: ResponsiveColumn<BacklogItem>[] = [
    {
      key: "what",
      header: "What",
      primary: true,
      cell: (item) => (
        <div className="space-y-1">
          <p>{item.state}</p>
          <CopyId value={item.id} />
        </div>
      ),
    },
    {
      key: "due",
      header: queue.deadline ? "Deadline" : "Past due",
      className: "whitespace-nowrap tabular-nums",
      cell: (item) => due(item.ageMs, queue.deadline),
    },
    {
      key: "attempts",
      header: "Attempts",
      className: "tabular-nums",
      cell: (item) => item.attempts ?? "—",
    },
    {
      key: "error",
      header: "Last error",
      cell: (item) =>
        item.lastError ? (
          <span
            title={item.lastError}
            className="line-clamp-2 max-w-xs text-xs text-muted-foreground"
          >
            {item.lastError}
          </span>
        ) : (
          "—"
        ),
    },
    {
      key: "open",
      header: "Open",
      className: "whitespace-nowrap text-xs",
      cell: (item) => (
        <span className="space-x-3">
          {item.links.map((link) => (
            <Link
              key={link.path}
              href={`${basePath}/${link.path}`}
              className="underline underline-offset-2"
            >
              {link.label}
            </Link>
          ))}
        </span>
      ),
    },
  ];
  const hasActions = items.rows.some((item) => actionFor(item) !== null);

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
        columns={columns}
        rows={items.rows}
        getRowId={(item) => item.id}
        rowActions={hasActions ? actionFor : undefined}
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
