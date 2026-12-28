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

import {
  FeedbackBatchBar,
  FeedbackBatchNotice,
} from "@/components/dashboard/backoffice/feedback/FeedbackBatchBar";
import {
  ACTIONS_IN_STATE,
  FEEDBACK_ACTIONS,
  FeedbackDrawer,
  type FeedbackAction,
} from "@/components/dashboard/backoffice/feedback/FeedbackDrawer";
import {
  RowButton,
  SectionTabs,
} from "@/components/dashboard/backoffice/money/money-parts";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { StaffSupportComposeDialog } from "@/components/dashboard/backoffice/support/StaffSupportComposeDialog";
import {
  AllCaughtUp,
  EmptyState,
  NoResults,
} from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useRowSelection } from "@/components/ui/responsive-table";
import { useToast } from "@/hooks/use-toast";
import { useListParams, type ListSort } from "@/hooks/useListParams";
import {
  FEEDBACK_STATES,
  FEEDBACK_STATE_LABEL,
  feedbackStateOf,
  type FeedbackState,
} from "@/lib/backoffice/feedback-states";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  feedbackPageSchema,
  type PlatformFeedback,
} from "@/lib/backoffice/people-list-schemas";
import { formatPerson } from "@/lib/backoffice/person";
import { PLATFORM_FEEDBACK_CATEGORY_LABEL } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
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

const ORDER_OPTIONS = [
  { value: "desc", label: "Newest first" },
  { value: "asc", label: "Oldest first" },
];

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
          ? "Nothing is marked as seen"
          : "Nothing is marked as done"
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
        "Feedback could not be loaded",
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

/** One feedback on the list: tick it, open it, or take its next step. */
function FeedbackRow({
  feedback,
  picked,
  busy,
  onPick,
  onOpen,
  onAction,
}: Readonly<{
  feedback: PlatformFeedback;
  /** Whether it is ticked; undefined where rows are not ticked. */
  picked: boolean | undefined;
  busy: boolean;
  onPick: () => void;
  onOpen: () => void;
  onAction: (action: FeedbackAction) => void;
}>) {
  const [next] = ACTIONS_IN_STATE[feedbackStateOf(feedback.status)];
  return (
    <ListRow
      roomy
      lead={
        picked === undefined ? undefined : (
          <Checkbox
            checked={picked}
            onCheckedChange={onPick}
            aria-label={`Tick ${feedback.title}`}
            className="relative z-10"
          />
        )
      }
      title={<RowButton onClick={onOpen}>{feedback.title}</RowButton>}
      detail={
        <>
          {formatPerson(feedback.user).primary} ·{" "}
          {PLATFORM_FEEDBACK_CATEGORY_LABEL[feedback.category]} ·{" "}
          <OperatorTime value={feedback.createdAt} />
        </>
      }
      meta={
        feedback.rating !== null && (
          <span className="text-sm tabular-nums">
            {feedback.rating} out of 5
          </span>
        )
      }
      actions={
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => onAction(next)}
        >
          {FEEDBACK_ACTIONS[next].label}
        </Button>
      }
    />
  );
}

/**
 * What people tell us about the product, in three tabs (New, Seen, Done) over
 * the five stored statuses. A row opens its full text; the tab, filters, order
 * and page live in the URL.
 */
export function FeedbackPage() {
  const { list, state, category, rating, query } = useFeedbackList();
  const { data, isPending, isError, isPlaceholderData, refetch } = query;
  const [reading, setReading] = useState<PlatformFeedback | null>(null);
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
  // Only new feedback can be marked seen, so only the New tab ticks rows.
  const ticks = state === "new";
  const picked = selection.selectedIds;

  const filtered = Boolean(list.q) || category !== null || rating !== null;
  const setSelect = (key: "category" | "rating") => (value: string) =>
    list.setFilter(key, value === ALL ? null : value);
  // Clear keeps the tab: it is where the operator is, not a filter.
  const clear = () =>
    list.setParams({
      q: "",
      sort: null,
      filters: { category: null, rating: null },
    });

  return (
    <>
      <PageHeader
        title="Feedback"
        description="What people tell us about the site. They get a notice each time you mark theirs."
      />
      <SectionTabs
        tabs={FEEDBACK_STATES.map((tab) => ({
          value: tab,
          label: FEEDBACK_STATE_LABEL[tab],
          count: data?.counts[tab],
        }))}
        value={state}
        onChange={(value) => {
          setBatchResults(null);
          list.setFilter("state", value === "new" ? null : value);
        }}
      >
        {batchResults && (
          <FeedbackBatchNotice
            results={batchResults}
            onDismiss={() => setBatchResults(null)}
          />
        )}
        <ListPanel
          filters={
            <div className="space-y-3">
              <FilterBar
                search={{
                  label: "Search feedback",
                  placeholder: "Words, name or email",
                  value: list.q,
                  onChange: list.setQ,
                }}
                selects={[
                  {
                    key: "category",
                    label: "About",
                    value: category ?? ALL,
                    options: [
                      { value: ALL, label: "About anything" },
                      ...(data?.categories ?? []).map((value) => ({
                        value,
                        label: PLATFORM_FEEDBACK_CATEGORY_LABEL[value],
                      })),
                    ],
                    onChange: setSelect("category"),
                  },
                  {
                    key: "rating",
                    label: "Rating",
                    value: rating ?? ALL,
                    options: RATING_OPTIONS,
                    onChange: setSelect("rating"),
                  },
                  {
                    key: "order",
                    label: "Order",
                    value: list.sort?.dir ?? NEWEST_FIRST.dir,
                    options: ORDER_OPTIONS,
                    onChange: (dir) =>
                      list.setSort({
                        key: NEWEST_FIRST.key,
                        dir: dir === "asc" ? "asc" : "desc",
                      }),
                  },
                ]}
                canClear={filtered}
                onClear={clear}
              />
              {ticks && rows.length > 0 && (
                <FeedbackBatchBar
                  count={picked.size}
                  allPicked={selection.allSelected}
                  busy={busy}
                  onPickAll={selection.onToggleAll}
                  onMarkSeen={() => markSeen([...picked])}
                />
              )}
            </div>
          }
          loading={isPending}
          failed={isError && !data}
          onRetry={() => void refetch()}
          errorTitle="Feedback could not be loaded"
          isEmpty={rows.length === 0}
          empty={
            <EmptyFeedback state={state} filtered={filtered} onClear={clear} />
          }
          stale={isPlaceholderData}
          pagination={
            data && {
              page: data.pagination.page,
              pageSize: data.pagination.limit,
              total: data.pagination.total,
              onPageChange: list.setPage,
            }
          }
        >
          {rows.map((feedback) => (
            <FeedbackRow
              key={feedback.id}
              feedback={feedback}
              picked={ticks ? picked.has(feedback.id) : undefined}
              busy={busy}
              onPick={() => selection.onToggle(feedback.id)}
              onOpen={() => setReading(feedback)}
              onAction={(action) => act(feedback, action)}
            />
          ))}
        </ListPanel>
      </SectionTabs>

      {reading && (
        <FeedbackDrawer
          feedback={reading}
          busy={busy}
          onAction={(action) => {
            act(reading, action);
            setReading(null);
          }}
          onOpenCase={() => {
            setCaseFor(reading);
            setReading(null);
          }}
          onClose={() => setReading(null)}
        />
      )}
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
    </>
  );
}
