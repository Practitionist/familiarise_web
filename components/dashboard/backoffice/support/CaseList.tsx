"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Inbox } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import {
  AllCaughtUp,
  EmptyState,
  NoResults,
} from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import { caseStatus, ticketPriority } from "@/lib/labels/backoffice-labels";
import { shortAge } from "@/lib/support/case-format";
import { caseKeyOf, parseCaseKey } from "@/lib/support/case-key";
import { throwSupportError } from "@/lib/support/error-copy";
import { INBOX_PAGE_SIZE } from "@/lib/support/inbox-query";
import { nearestDeadlineChip } from "@/lib/support/sla-hint";
import { supportKeys } from "@/lib/support/support-keys";
import {
  inboxBatchResponseSchema,
  type InboxBatchAction,
  type InboxBatchResult,
} from "@/schemas/backoffice/support-inbox";
import type { InboxRow } from "@/types/support-case";
import { getInitials } from "@/utils/formatting";
import { cn } from "@/utils/tailwind";

import { InboxBatchBar, batchOutcome } from "./InboxBatchBar";
import { useInboxList } from "./useInboxList";
import { useOperators } from "./useOperators";

const SETTLED = new Set(["RESOLVED", "CLOSED"]);

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next case" },
  { keys: "k", does: "Previous case" },
  { keys: "Enter", does: "Open the case" },
  { keys: "a", does: "Assign the case to me" },
  { keys: "/", does: "Search" },
  { keys: "?", does: "Show this list" },
];

const caseIdOf = (key: string) => parseCaseKey(key)?.id ?? null;

/** One case: who and how old with its nearest deadline, then the subject; priority and owner on the right. */
function CaseRow({
  row,
  href,
  active,
  atCursor,
  selected,
  onSelect,
}: Readonly<{
  row: InboxRow;
  href: string;
  active: boolean;
  atCursor: boolean;
  selected: boolean;
  onSelect: (selected: boolean) => void;
}>) {
  const deadline = nearestDeadlineChip(row.sla);
  const item = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (atCursor) item.current?.scrollIntoView?.({ block: "nearest" });
  }, [atCursor]);
  const requester = row.requester.name ?? "Unknown user";
  const assignee = row.assignee
    ? (row.assignee.name ?? "Operator")
    : "Unassigned";
  return (
    <li
      ref={item}
      data-cursor={atCursor || undefined}
      aria-current={atCursor ? "true" : undefined}
      className={cn(
        "flex items-start gap-1 transition-colors hover:bg-muted/50",
        active && "bg-muted",
        atCursor && "ring-2 ring-inset ring-ring",
      )}
    >
      <div className="pl-3 pt-3.5">
        <Checkbox
          checked={selected}
          onCheckedChange={(value) => onSelect(value === true)}
          aria-label={`Select the case from ${requester}: ${row.subject}`}
        />
      </div>
      <Link
        href={href}
        aria-current={active ? "page" : undefined}
        className="block min-w-0 flex-1 py-3 pl-2 pr-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {/* The name and its age may take the whole line; in a narrow pane the deadline wraps under them, so the name is cut only when it alone is too long. */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <div
                data-case-who=""
                className="flex min-w-0 max-w-full items-center gap-2"
              >
                <span className="truncate text-sm font-medium text-foreground">
                  {requester}
                </span>
                <time
                  dateTime={row.lastActivityAt}
                  className="shrink-0 text-xs tabular-nums text-muted-foreground"
                >
                  {shortAge(row.lastActivityAt)}
                </time>
              </div>
              {deadline && (
                <StatusBadge {...deadline} variant="dot" size="sm" />
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-2">
              <p className="min-w-0 truncate text-sm text-muted-foreground">
                {row.subject}
              </p>
              {row.requester.callbackRequested ? (
                <StatusBadge label="Callback" tone="critical" size="sm" />
              ) : (
                SETTLED.has(row.status) && (
                  <StatusBadge {...caseStatus(row.status)} size="sm" />
                )
              )}
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <StatusBadge
              {...ticketPriority(row.priority)}
              variant="dot"
              size="sm"
            />
            <span
              title={assignee}
              className="text-xs font-medium tabular-nums text-muted-foreground"
            >
              <span className="sr-only">
                {row.assignee ? `Assigned to ${assignee}` : "Unassigned"}
              </span>
              <span aria-hidden>
                {row.assignee ? getInitials(assignee) : "—"}
              </span>
            </span>
          </div>
        </div>
      </Link>
    </li>
  );
}

/** What the last batch did: the tally, and each case that was refused with its reason. */
function BatchNotice({
  action,
  results,
  hrefOf,
  onDismiss,
}: Readonly<{
  action: InboxBatchAction;
  results: readonly InboxBatchResult[];
  hrefOf: (id: string) => string;
  onDismiss: () => void;
}>) {
  const { summary, refused } = batchOutcome(action, results);
  return (
    <div className="space-y-1 rounded-lg border border-border bg-card px-3 py-2 text-sm">
      <div className="flex items-start justify-between gap-2">
        {/* The live region holds the tally only; the button and the case links sit outside it. */}
        <output className="block font-medium text-foreground">
          {summary}
          {refused.length > 0 ? ":" : ""}
        </output>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-xs text-muted-foreground"
          onClick={onDismiss}
        >
          Dismiss
        </Button>
      </div>
      {refused.length > 0 && (
        <ul className="space-y-1 text-muted-foreground">
          {refused.map((result) => (
            <li key={result.id}>
              <Link
                href={hrefOf(result.id)}
                className="font-medium text-foreground underline-offset-4 hover:underline"
              >
                {result.reference ?? "Case"}
              </Link>
              {`: ${result.error ?? "It could not be changed."}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The inbox's list pane: one server page of cases, ticked for batch actions and walked by keyboard. */
export function CaseList({
  activeKey,
  onFocusSearch,
  onClearFilters,
  filtered,
}: Readonly<{
  activeKey: string | null;
  onFocusSearch: () => void;
  onClearFilters: () => void;
  /** A search or a filter other than the view is set. */
  filtered: boolean;
}>) {
  const { viewerId } = useBackofficeCapability();
  const router = useRouter();
  const qc = useQueryClient();
  const { list, cases, rows, caseHref } = useInboxList();
  const operators = useOperators();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [cursor, setCursor] = useState(-1);
  const [helpOpen, setHelpOpen] = useState(false);
  const [outcome, setOutcome] = useState<{
    action: InboxBatchAction;
    results: InboxBatchResult[];
  } | null>(null);

  const batch = useMutation({
    mutationFn: async (input: {
      ids: string[];
      action: InboxBatchAction;
    }): Promise<InboxBatchResult[]> => {
      const res = await fetch("/api/staff/support-inbox/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) await throwSupportError(res, "support inbox batch");
      return inboxBatchResponseSchema.parse(await res.json()).results;
    },
    onSuccess: (results, input) => {
      setOutcome({ action: input.action, results });
      // A refused case stays ticked so it can be retried or opened.
      const refused = new Set(
        results.filter((result) => !result.ok).map((result) => result.id),
      );
      setSelected(
        (current) =>
          new Set(
            [...current].filter((key) => refused.has(caseIdOf(key) ?? "")),
          ),
      );
      void qc.invalidateQueries({ queryKey: supportKeys.all });
      void qc.invalidateQueries({ queryKey: ["backoffice-nav-counts"] });
    },
  });

  const ticked = rows.filter((row) => selected.has(row.key));
  const run = async (keys: readonly string[], action: InboxBatchAction) => {
    const ids = keys.flatMap((key) => caseIdOf(key) ?? []);
    if (ids.length === 0) return;
    await batch.mutateAsync({ ids, action });
  };

  const activeIndex = rows.findIndex((row) => row.key === activeKey);
  const index = activeKey ? activeIndex : Math.min(cursor, rows.length - 1);
  useListKeyboardNav({
    count: rows.length,
    index,
    // With a case open the keys walk from case to case; otherwise they move the cursor.
    onMove: (next) => {
      if (activeKey && next >= 0) router.push(caseHref(rows[next].key));
      else setCursor(next);
    },
    resetKey: listViewKey(list),
    onOpen: (at) => router.push(caseHref(rows[at].key)),
    keys: {
      a: (at) => {
        if (at < 0 || batch.isPending) return;
        void run([rows[at].key], {
          type: "assign",
          assignedToId: viewerId,
        }).catch(() => undefined);
      },
      "/": onFocusSearch,
      "?": () => setHelpOpen(true),
    },
  });
  const cursorRow = !activeKey && index >= 0 ? rows[index] : undefined;

  if (cases.isError && !cases.data) {
    return (
      <ErrorState
        title="Couldn't load the inbox"
        onRetry={() => void cases.refetch()}
      />
    );
  }
  if (!cases.data) {
    return (
      <div className="space-y-2">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-20 w-full" />
        ))}
      </div>
    );
  }
  const { total, truncated } = cases.data;
  const view = list.filters.view ?? "needs-reply";
  const allTicked = rows.length > 0 && ticked.length === rows.length;

  let empty = <AllCaughtUp />;
  if (filtered) empty = <NoResults onClear={onClearFilters} />;
  else if (view === "all")
    empty = <EmptyState icon={Inbox} title="No cases yet" />;

  return (
    <div className="space-y-3">
      {ticked.length > 0 && (
        <InboxBatchBar
          count={ticked.length}
          busy={batch.isPending}
          viewerId={viewerId}
          operators={operators.data ?? []}
          onAction={(action) =>
            run(
              ticked.map((row) => row.key),
              action,
            )
          }
          onClear={() => setSelected(new Set())}
        />
      )}
      {batch.isError && (
        <p role="alert" className="text-sm text-destructive">
          {batch.error instanceof Error
            ? batch.error.message
            : "That didn't go through. Please try again."}
        </p>
      )}
      {outcome && (
        <BatchNotice
          action={outcome.action}
          results={outcome.results}
          hrefOf={(id) => caseHref(caseKeyOf({ kind: "case", id }))}
          onDismiss={() => setOutcome(null)}
        />
      )}
      {rows.length === 0 ? (
        empty
      ) : (
        <>
          <label className="flex items-center gap-2 px-3 text-xs text-muted-foreground">
            <Checkbox
              checked={allTicked}
              onCheckedChange={(value) =>
                setSelected(
                  value === true
                    ? new Set(rows.map((row) => row.key))
                    : new Set(),
                )
              }
            />
            Select all on this page
          </label>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {rows.map((row, at) => (
              <CaseRow
                key={row.key}
                row={row}
                href={caseHref(row.key)}
                active={row.key === activeKey}
                atCursor={!activeKey && at === index}
                selected={selected.has(row.key)}
                onSelect={(on) =>
                  setSelected((current) => {
                    const next = new Set(current);
                    if (on) next.add(row.key);
                    else next.delete(row.key);
                    return next;
                  })
                }
              />
            ))}
          </ul>
        </>
      )}
      <TablePagination
        page={list.page}
        pageSize={INBOX_PAGE_SIZE}
        total={total}
        onPageChange={list.setPage}
      />
      {truncated && (
        <p className="text-xs text-muted-foreground">
          Showing the most recent cases. Narrow the filters to reach older ones.
        </p>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-xs text-muted-foreground"
        onClick={() => setHelpOpen(true)}
      >
        Keyboard shortcuts
      </Button>
      <ShortcutsSheet
        open={helpOpen}
        onOpenChange={setHelpOpen}
        shortcuts={SHORTCUTS}
      />
      {/* Text only: the case the keyboard cursor moved to. */}
      <span aria-live="polite" data-cursor-announcement="" className="sr-only">
        {cursorRow
          ? `Case ${index + 1} of ${rows.length}: ${cursorRow.requester.name ?? "Unknown user"}, ${cursorRow.subject}`
          : ""}
      </span>
    </div>
  );
}
