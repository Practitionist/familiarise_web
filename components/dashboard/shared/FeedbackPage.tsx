"use client";

import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { PlatformFeedbackCategory } from "@prisma/client";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  FeedbackBatchBar,
  FeedbackBatchNotice,
} from "@/components/dashboard/backoffice/feedback/FeedbackBatchBar";
import {
  FEEDBACK_ACTIONS,
  FeedbackRowAction,
  feedbackColumns,
  type FeedbackAction,
} from "@/components/dashboard/backoffice/feedback/feedback-columns";
import { StaffSupportComposeDialog } from "@/components/dashboard/backoffice/support/StaffSupportComposeDialog";
import {
  AllCaughtUp,
  EmptyState,
  NoResults,
} from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  ResponsiveTable,
  useRowSelection,
} from "@/components/ui/responsive-table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useListParams, type ListSort } from "@/hooks/useListParams";
import {
  FEEDBACK_STATES,
  FEEDBACK_STATE_LABEL,
  type FeedbackState,
} from "@/lib/backoffice/feedback-states";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  feedbackPageSchema,
  type PlatformFeedback,
} from "@/lib/backoffice/people-list-schemas";
import { PLATFORM_FEEDBACK_CATEGORY_LABEL } from "@/lib/labels/session-labels";
import { MAX_TITLE_LENGTH } from "@/lib/validation/input-limits";
import {
  feedbackBatchResponseSchema,
  type FeedbackBatchResult,
} from "@/schemas/backoffice/feedback";

const API = "/api/staff/feedbacks";
const QUERY_KEY = ["admin-feedbacks"] as const;
const PAGE_SIZE = 20;
const FILTER_KEYS = ["state", "category", "rating"] as const;
const NEWEST_FIRST: ListSort = { key: "createdAt", dir: "desc" };
const ALL = "all";

const stateParam = z.enum(FEEDBACK_STATES).catch("new");
const categoryParam = z
  .nativeEnum(PlatformFeedbackCategory)
  .nullable()
  .catch(null);
const ratingParam = z.enum(["1", "2", "3", "4", "5"]).nullable().catch(null);
const refusalSchema = z.object({ error: z.string() });

const RATING_OPTIONS = [
  { value: ALL, label: "Any rating" },
  ...["5", "4", "3", "2", "1"].map((rating) => ({
    value: rating,
    label: `${rating} out of 5`,
  })),
];

const withCount = (label: string, count: number | undefined) =>
  count === undefined ? label : `${label} (${count})`;

async function refusalOf(response: Response, fallback: string) {
  const body = refusalSchema.safeParse(await response.json().catch(() => null));
  return new Error(body.success ? body.data.error : fallback);
}

/** What an empty tab says: a filtered list offers Clear, an empty New tab is good news. */
function EmptyFeedback({
  state,
  filtered,
  onClear,
}: Readonly<{ state: FeedbackState; filtered: boolean; onClear: () => void }>) {
  if (filtered) return <NoResults onClear={onClear} />;
  if (state === "new") return <AllCaughtUp />;
  return (
    <EmptyState
      title={
        state === "seen"
          ? "No feedback is marked as seen"
          : "No feedback is marked as done"
      }
    />
  );
}

/** The list the URL describes: its tab, filters, sort and page, and the one page of rows behind them. */
function useFeedbackList() {
  const list = useListParams({
    filterKeys: FILTER_KEYS,
    defaultSort: NEWEST_FIRST,
  });
  const state = stateParam.parse(list.filters.state ?? undefined);
  const category = categoryParam.parse(list.filters.category);
  const rating = ratingParam.parse(list.filters.rating);

  const request = new URLSearchParams({
    state,
    order: list.sort?.dir ?? NEWEST_FIRST.dir,
    page: String(list.page),
    limit: String(PAGE_SIZE),
  });
  if (category) request.set("category", category);
  if (rating) request.set("rating", rating);
  if (list.q) request.set("search", list.q);
  const requestQuery = request.toString();

  const query = useQuery({
    queryKey: [...QUERY_KEY, requestQuery],
    queryFn: async () => {
      const response = await fetch(`${API}?${requestQuery}`);
      return readListBody(
        response,
        feedbackPageSchema,
        "Failed to fetch feedback",
      );
    },
    placeholderData: keepPreviousData,
  });
  // Only this page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    query.isPlaceholderData ? undefined : query.data?.pagination.total,
    PAGE_SIZE,
  );

  return { list, state, category, rating, query };
}

/** One feedback's status change, and Mark seen for the ticked rows; both refresh the list. */
function useFeedbackWrites(
  onBatchDone: (results: FeedbackBatchResult[]) => void,
) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  const failed = (error: Error) =>
    toast({
      title: "The feedback was not updated",
      description: error.message,
      variant: "destructive",
    });

  const setStatus = useMutation({
    mutationFn: async ({
      feedback,
      action,
    }: {
      feedback: PlatformFeedback;
      action: FeedbackAction;
    }) => {
      const response = await fetch(`${API}/${feedback.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: FEEDBACK_ACTIONS[action].status }),
      });
      if (!response.ok) {
        throw await refusalOf(response, "Try again in a moment.");
      }
    },
    onSuccess: (_, { action }) => {
      toast({ title: FEEDBACK_ACTIONS[action].done });
      refresh();
    },
    onError: failed,
  });

  const markSeen = useMutation({
    mutationFn: async (ids: string[]) => {
      const response = await fetch(`${API}/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, status: "ACKNOWLEDGED" }),
      });
      if (!response.ok) {
        throw await refusalOf(response, "Try again in a moment.");
      }
      return feedbackBatchResponseSchema.parse(await response.json()).results;
    },
    onSuccess: (results) => {
      onBatchDone(results);
      refresh();
    },
    onError: failed,
  });

  return {
    busy: setStatus.isPending || markSeen.isPending,
    act: (feedback: PlatformFeedback, action: FeedbackAction) =>
      setStatus.mutate({ feedback, action }),
    markSeen: (ids: string[]) => markSeen.mutate(ids),
  };
}

/** The table's renderer for the one action a row shows. */
function feedbackRowAction(
  busy: boolean,
  onAction: (feedback: PlatformFeedback, action: FeedbackAction) => void,
) {
  return (feedback: PlatformFeedback) => (
    <FeedbackRowAction feedback={feedback} busy={busy} onAction={onAction} />
  );
}

/**
 * Product feedback in three tabs (New, Seen, Done) over the five stored
 * statuses. A row opens its full text in place; the list's tab, filters, sort
 * and page live in the URL.
 */
export function FeedbackPage() {
  const { basePath, can } = useBackofficeCapability();
  const { list, state, category, rating, query } = useFeedbackList();
  const { data, isPending, isError, refetch } = query;

  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [caseFor, setCaseFor] = useState<PlatformFeedback | null>(null);
  const [batchResults, setBatchResults] = useState<
    FeedbackBatchResult[] | null
  >(null);

  const rows = data?.feedbacks ?? [];
  const selection = useRowSelection(rows.map((row) => row.id));
  const { busy, act, markSeen } = useFeedbackWrites((results) => {
    setBatchResults(results);
    selection.clear();
  });
  const toggleExpand = (id: string) =>
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const filtered = Boolean(list.q) || category !== null || rating !== null;
  const categoryOptions = [
    { value: ALL, label: "All categories" },
    ...(data?.categories ?? []).map((value) => ({
      value,
      label: PLATFORM_FEEDBACK_CATEGORY_LABEL[value],
    })),
  ];
  const setSelect = (key: "category" | "rating") => (value: string) =>
    list.setFilter(key, value === ALL ? null : value);
  // Clear keeps the tab: it is where the operator is, not a filter.
  const clear = () =>
    list.setParams({
      q: "",
      sort: null,
      filters: { category: null, rating: null },
    });

  const columns = feedbackColumns({
    basePath,
    canOpenUsers: can("users.read"),
    canOpenCase: can("tickets.manage"),
    expandedIds,
    busy,
    onToggleExpand: toggleExpand,
    onAction: act,
    onOpenCase: setCaseFor,
  });

  return (
    <div className="space-y-6">
      <PageHeader title="Feedback" />
      <Tabs
        value={state}
        onValueChange={(value) => {
          setBatchResults(null);
          list.setFilter("state", value === "new" ? null : value);
        }}
      >
        <TabsList>
          {FEEDBACK_STATES.map((tab) => (
            <TabsTrigger key={tab} value={tab}>
              {withCount(FEEDBACK_STATE_LABEL[tab], data?.counts[tab])}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={state} className="space-y-4">
          {batchResults && (
            <FeedbackBatchNotice
              results={batchResults}
              onDismiss={() => setBatchResults(null)}
            />
          )}
          <ResponsiveTable<PlatformFeedback>
            toolbar={
              <FilterBar
                search={{
                  label: "Search feedback",
                  placeholder: "Search feedback",
                  value: list.q,
                  onChange: list.setQ,
                }}
                selects={[
                  {
                    key: "category",
                    label: "Category",
                    value: category ?? ALL,
                    options: categoryOptions,
                    onChange: setSelect("category"),
                  },
                  {
                    key: "rating",
                    label: "Rating",
                    value: rating ?? ALL,
                    options: RATING_OPTIONS,
                    onChange: setSelect("rating"),
                  },
                ]}
                canClear={filtered}
                onClear={clear}
              />
            }
            columns={columns}
            rows={rows}
            getRowId={(feedback) => feedback.id}
            onRowClick={(feedback) => toggleExpand(feedback.id)}
            rowActions={feedbackRowAction(busy, act)}
            // Only new feedback can be marked seen, so only the New tab ticks rows.
            selectable={state === "new"}
            selectedIds={selection.selectedIds}
            allSelected={selection.allSelected}
            onToggle={selection.onToggle}
            onToggleAll={selection.onToggleAll}
            bulkBar={
              <FeedbackBatchBar
                count={selection.selectedIds.size}
                busy={busy}
                onMarkSeen={() => markSeen([...selection.selectedIds])}
                onClear={selection.clear}
              />
            }
            sort={list.sort}
            onSortChange={list.setSort}
            isLoading={isPending && !data}
            error={isError && !data}
            onRetry={() => void refetch()}
            empty={
              <EmptyFeedback
                state={state}
                filtered={filtered}
                onClear={clear}
              />
            }
          />
          {data && data.pagination.total > 0 && (
            <TablePagination
              page={data.pagination.page}
              pageSize={data.pagination.limit}
              total={data.pagination.total}
              onPageChange={list.setPage}
            />
          )}
        </TabsContent>
      </Tabs>

      {caseFor && (
        <StaffSupportComposeDialog
          // A fresh dialog per feedback: its author and title are read once.
          key={caseFor.id}
          open
          onOpenChange={(open) => !open && setCaseFor(null)}
          initial={{
            user: {
              id: caseFor.user.id,
              name: caseFor.user.name,
              email: caseFor.user.email,
              role: caseFor.user.role,
            },
            title: caseFor.title.slice(0, MAX_TITLE_LENGTH),
          }}
        />
      )}
    </div>
  );
}
