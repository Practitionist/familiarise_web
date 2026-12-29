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
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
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
import { CASE_TOPIC_LABEL } from "@/lib/support/case-topic";
import {
  inboxBatchResponseSchema,
  type InboxBatchAction,
  type InboxBatchResult,
} from "@/schemas/backoffice/support-inbox";
import type { InboxRow } from "@/types/support-case";
import { cn } from "@/utils/tailwind";

import { InboxBatchBar, batchOutcome } from "./InboxBatchBar";
import { useInboxList } from "./useInboxList";
import { useOperators } from "./useOperators";

const SETTLED = new Set(["RESOLVED", "CLOSED"]);

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next case" },
  { keys: "k", does: "Previous case" },
  { keys: "Enter", does: "Open the case" },
  { keys: "a", does: "Take the case" },
  { keys: "/", does: "Search" },
  { keys: "?", does: "Show this list" },
];

const caseIdOf = (key: string) => parseCaseKey(key)?.id ?? null;

/**
 * One case. In the list it says the subject, then who and what about; beside an
 * open conversation it leads with the person. The link is the case's own page;
 * the split view chooses the case instead.
 */
function CaseRow({
  row,
  href,
  split,
  active,
  atCursor,
  selected,
  onSelect,
  onChoose,
}: Readonly<{
  row: InboxRow;
  href: string;
  split: boolean;
  active: boolean;
  atCursor: boolean;
  selected: boolean;
  onSelect: (selected: boolean) => void;
  onChoose: () => void;
}>) {
  const deadline = nearestDeadlineChip(row.sla);
  const item = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (atCursor || (split && active))
      item.current?.scrollIntoView?.({ block: "nearest" });
  }, [atCursor, split, active]);
  const requester = row.requester.name ?? "Unknown user";
  const assignee = row.assignee
    ? (row.assignee.name ?? "Operator")
    : "Nobody yet";
  const chip = SETTLED.has(row.status) ? caseStatus(row.status) : deadline;
  // Only the priorities that change what to do next are written out.
  const urgent =
    row.priority === "HIGH" || row.priority === "URGENT"
      ? ` · ${ticketPriority(row.priority).label} priority`
      : "";
  const wantsCall = row.requester.callbackRequested && (
    <span className="font-medium text-foreground"> · wants a call</span>
  );
  const reference = row.reference ? ` · ${row.reference}` : "";
  const about = `${CASE_TOPIC_LABEL[row.topic]}${reference}`;
  return (
    <li
      ref={item}
      data-cursor={atCursor || undefined}
      aria-current={atCursor ? "true" : undefined}
      className={cn(
        "relative flex items-start gap-1 hover:bg-muted/50",
        active &&
          "bg-muted before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-foreground",
        atCursor && "ring-2 ring-inset ring-ring",
      )}
    >
      <div className="pl-4 pt-4 sm:pl-5">
        <Checkbox
          checked={selected}
          onCheckedChange={(value) => onSelect(value === true)}
          aria-label={`Choose the case from ${requester}: ${row.subject}`}
        />
      </div>
      <Link
        href={href}
        aria-current={active ? "true" : undefined}
        onClick={(event) => {
          // A new tab or window still opens the case's page.
          if (!split || event.metaKey || event.ctrlKey || event.shiftKey)
            return;
          event.preventDefault();
          onChoose();
        }}
        className={cn(
          "flex min-h-[60px] min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1.5 py-3 pl-3 pr-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          !split && "lg:flex-nowrap lg:pr-5",
        )}
      >
        {split ? (
          <span className="block w-full min-w-0">
            <span className="flex items-baseline justify-between gap-3">
              <span data-case-who="" className="truncate text-sm font-medium">
                {requester}
              </span>
              <time
                dateTime={row.lastActivityAt}
                className="shrink-0 text-[13px] tabular-nums text-muted-foreground"
              >
                {shortAge(row.lastActivityAt)}
              </time>
            </span>
            <span className="mt-0.5 block break-words text-sm">
              {row.subject}
              {urgent}
              {wantsCall}
            </span>
          </span>
        ) : (
          <span className="block min-w-0 flex-1 basis-60">
            <span className="block break-words text-sm font-medium">
              {row.subject}
            </span>
            <span className="block break-words text-[13px] leading-5 text-muted-foreground">
              <span data-case-who="">
                {requester}{" "}
                <time dateTime={row.lastActivityAt} className="tabular-nums">
                  {shortAge(row.lastActivityAt)}
                </time>
              </span>{" "}
              · {about}
              {urgent}
              {wantsCall}
            </span>
          </span>
        )}
        <span
          className={cn(
            "flex flex-wrap items-center gap-x-3 gap-y-1",
            split
              ? "w-full justify-between"
              : "lg:w-72 lg:shrink-0 lg:justify-between",
          )}
        >
          <span>{chip && <StatusBadge {...chip} />}</span>
          <span className="text-[13px] text-muted-foreground">{assignee}</span>
        </span>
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
    <div className="space-y-1 border-b border-border px-4 py-2 text-sm sm:px-5">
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
  split = false,
  onChoose,
  onFocusSearch,
  onClearFilters,
  filtered,
}: Readonly<{
  /** The case chosen in the split view; null in the list. */
  activeKey: string | null;
  split?: boolean;
  onChoose?: (key: string) => void;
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
    // Beside a conversation the keys walk from case to case; otherwise they move the cursor.
    onMove: (next) => {
      if (split && next >= 0) onChoose?.(rows[next].key);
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
  const cursorRow = !split && index >= 0 ? rows[index] : undefined;

  if (cases.isError && !cases.data) {
    return (
      <ErrorState
        title="Couldn't load the cases"
        onRetry={() => void cases.refetch()}
      />
    );
  }
  if (!cases.data) {
    return (
      <output aria-busy="true" className="block divide-y divide-border">
        <span className="sr-only">Loading cases…</span>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className="block space-y-2 px-5 py-3">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-3 w-1/3" />
          </span>
        ))}
      </output>
    );
  }
  const { total, truncated } = cases.data;
  const view = list.filters.view ?? "needs-reply";
  const allTicked = rows.length > 0 && ticked.length === rows.length;

  let empty = (
    <EmptyState
      title="Nobody is waiting"
      description="New cases show here the moment someone asks for help."
    />
  );
  if (filtered) empty = <NoResults onClear={onClearFilters} />;
  else if (view === "all")
    empty = <EmptyState icon={Inbox} title="No cases yet" />;

  return (
    <div>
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
        <p role="alert" className="px-4 py-2 text-sm text-destructive sm:px-5">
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
          <label className="flex min-h-10 items-center gap-3 border-b border-border px-4 text-[13px] text-muted-foreground sm:px-5">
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
            <span>Choose all on this page</span>
          </label>
          <ul aria-label="Cases" className="divide-y divide-border">
            {rows.map((row, at) => (
              <CaseRow
                key={row.key}
                row={row}
                href={caseHref(row.key)}
                split={split}
                active={split && row.key === activeKey}
                atCursor={!split && at === index}
                selected={selected.has(row.key)}
                onChoose={() => onChoose?.(row.key)}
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
      {total > 0 && (
        <TablePagination
          page={list.page}
          pageSize={INBOX_PAGE_SIZE}
          total={total}
          onPageChange={list.setPage}
          className="border-t border-border px-4 py-3 sm:px-5"
        />
      )}
      {truncated && (
        <p className="px-4 pb-3 text-[13px] text-muted-foreground sm:px-5">
          Showing the most recent cases. Narrow the filters to reach older ones.
        </p>
      )}
      <div className="hidden flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-5 py-2 text-[13px] text-muted-foreground sm:flex">
        <span>J and K move</span>
        <span>Enter opens</span>
        <span>A takes it</span>
        <span>/ searches</span>
        <Button
          variant="link"
          className="h-10 px-0 text-[13px]"
          onClick={() => setHelpOpen(true)}
        >
          Keyboard shortcuts
        </Button>
      </div>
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
