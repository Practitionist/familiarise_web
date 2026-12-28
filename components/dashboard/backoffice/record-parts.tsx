"use client";

/** The blocks the back office's queues and record pages are built from. */
import { formatDistanceToNowStrict } from "date-fns";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/utils/tailwind";

/** A record page: the work on the left, the facts beside it from a laptop up. */
export function RecordLayout({
  children,
  side,
}: Readonly<{ children: ReactNode; side?: ReactNode }>) {
  if (!side) return <div className="max-w-3xl space-y-6">{children}</div>;
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-6">{children}</div>
      <div className="min-w-0 space-y-6">{side}</div>
    </div>
  );
}

export type Line = [label: string, value: ReactNode, hint?: ReactNode];

/** Facts as ruled label and value lines. */
export function Lines({ items }: Readonly<{ items: (Line | false | null)[] }>) {
  return (
    <dl className="divide-y divide-border px-4 sm:px-5">
      {items.map(
        (item) =>
          item && (
            <div
              key={item[0]}
              className="flex min-w-0 items-baseline justify-between gap-4 py-2.5"
            >
              <dt className="shrink-0 text-[13px] text-muted-foreground">
                {item[0]}
              </dt>
              <dd className="min-w-0 break-words text-right text-sm">
                {item[1]}
                {item[2] && (
                  <span className="block text-xs text-muted-foreground">
                    {item[2]}
                  </span>
                )}
              </dd>
            </div>
          ),
      )}
    </dl>
  );
}

export function Initials({ name }: Readonly<{ name: string }>) {
  return (
    <span
      aria-hidden
      className="inline-grid h-9 w-9 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold uppercase text-muted-foreground"
    >
      {name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((word) => word[0])
        .join("")}
    </span>
  );
}

/** How long something has been waiting, in words. */
export function Waited({ since }: Readonly<{ since: string | Date }>) {
  return (
    <span className="whitespace-nowrap text-[13px] text-muted-foreground">
      waited {formatDistanceToNowStrict(new Date(since))}
    </span>
  );
}

/**
 * One thing in a list. With `href` the whole row opens it; buttons in `actions`
 * and links in `detail` stay clickable above that.
 */
export function ListRow({
  href,
  title,
  detail,
  lead,
  meta,
  actions,
  current = false,
  roomy = false,
}: Readonly<{
  href?: string;
  title: ReactNode;
  detail?: ReactNode;
  lead?: ReactNode;
  /** Status, amount or waiting time: right of the title, under it on a phone. */
  meta?: ReactNode;
  actions?: ReactNode;
  /** The row the keyboard is on. */
  current?: boolean;
  /** For a row with columns of figures and buttons: it stays stacked until they fit beside the menu. */
  roomy?: boolean;
}>) {
  return (
    <li
      aria-current={current ? "true" : undefined}
      className={cn(
        "relative flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-5",
        roomy ? "lg:flex-nowrap" : "sm:flex-nowrap",
        href && "hover:bg-muted/50",
        current && "bg-muted/60",
      )}
    >
      {lead && <span className="shrink-0">{lead}</span>}
      <div className="min-w-0 flex-1 basis-40">
        <div className="break-words text-sm font-medium">
          {href ? (
            <Link
              href={href}
              className="rounded-sm after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
            >
              {title}
            </Link>
          ) : (
            title
          )}
        </div>
        {detail && (
          <div className="break-words text-[13px] leading-5 text-muted-foreground">
            {detail}
          </div>
        )}
      </div>
      {meta && (
        <div
          className={cn(
            "order-last flex w-full flex-wrap items-center gap-x-4 gap-y-1",
            roomy
              ? "lg:order-none lg:w-auto lg:shrink-0 lg:justify-end"
              : "sm:order-none sm:w-auto sm:shrink-0 sm:justify-end",
          )}
        >
          {meta}
        </div>
      )}
      {actions && (
        <div className="relative z-10 flex max-w-full shrink-0 flex-wrap items-center gap-2">
          {actions}
        </div>
      )}
      {href && !actions && (
        <ChevronRight
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      )}
    </li>
  );
}

/** Rows while they load. */
export function RowsLoading({ rows = 4 }: Readonly<{ rows?: number }>) {
  return (
    <output aria-busy="true" className="block divide-y divide-border">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="block space-y-2 px-4 py-3.5 sm:px-5">
          <Skeleton className="h-4 w-52 max-w-full" />
          <Skeleton className="h-3 w-72 max-w-full" />
        </span>
      ))}
    </output>
  );
}

/**
 * One list in one panel: its filters, then loading, failure, nothing or the
 * rows, then the pages. The pages stay on an empty page so it can page back.
 */
export function ListPanel({
  title,
  action,
  filters,
  loading,
  failed,
  onRetry,
  errorTitle,
  empty,
  isEmpty,
  stale = false,
  pagination,
  children,
}: Readonly<{
  title?: ReactNode;
  action?: ReactNode;
  filters?: ReactNode;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  errorTitle?: string;
  empty: ReactNode;
  isEmpty: boolean;
  /** Another page or filter is on its way: the old rows stay, dimmed. */
  stale?: boolean;
  pagination?: {
    page: number;
    pageSize: number;
    total: number;
    onPageChange: (page: number) => void;
  };
  children: ReactNode;
}>) {
  let body: ReactNode;
  if (failed) body = <ErrorState title={errorTitle} onRetry={onRetry} />;
  else if (loading) body = <RowsLoading />;
  else if (isEmpty) body = empty;
  else body = <PanelRows>{children}</PanelRows>;
  return (
    <Panel title={title} action={action}>
      {filters && (
        <div className="border-b border-border px-4 py-3 sm:px-5 [&_button]:min-h-10 [&_input]:min-h-10">
          {filters}
        </div>
      )}
      <div aria-busy={stale} className={stale ? "opacity-60" : undefined}>
        {body}
      </div>
      {!failed && pagination && pagination.total > 0 && (
        <TablePagination
          {...pagination}
          className="border-t border-border px-4 py-3 sm:px-5"
        />
      )}
    </Panel>
  );
}
