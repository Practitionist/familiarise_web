"use client";

import { formatDistanceToNow } from "date-fns";

import { AllCaughtUp, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import type { StaffBlogSubmissionRow } from "@/lib/blog-submissions/contract";
import {
  BLOG_SUBMISSION_STATUS,
  blogTopicTitle,
} from "@/lib/labels/blog-submission-labels";

import {
  BLOG_QUEUE_PAGE_SIZE,
  useBlogSubmissionList,
} from "./useBlogSubmissionList";

/** The default view: everything waiting for a decision. */
const WAITING = "waiting";

const STATUS_OPTIONS = [
  { value: WAITING, label: "Waiting for a decision" },
  ...Object.entries(BLOG_SUBMISSION_STATUS)
    .filter(([value]) => value !== "SUBMITTED")
    .map(([value, { label }]) => ({ value, label })),
];

const COLUMNS: ResponsiveColumn<StaffBlogSubmissionRow>[] = [
  {
    key: "article",
    header: "Article",
    primary: true,
    cell: (row) => (
      <span className="break-words">
        {row.title}
        <span className="block text-xs text-muted-foreground">
          {row.author.name}
        </span>
      </span>
    ),
  },
  {
    key: "topic",
    header: "Topic",
    cell: blogTopicTitle,
  },
  {
    key: "advice",
    header: "Approval",
    cell: (row) => (row.isSensitive ? "Admin only" : "Staff or admin"),
  },
  { key: "version", header: "Version", cell: (row) => row.round },
  {
    key: "sent",
    header: "Sent",
    className: "whitespace-nowrap",
    cell: (row) => `${formatDistanceToNow(new Date(row.submittedAt))} ago`,
  },
  {
    key: "status",
    header: "Status",
    cell: (row) => <StatusBadge {...BLOG_SUBMISSION_STATUS[row.status]} />,
  },
];

/** The blog submission queue, longest waiting first, each row opening its own page. */
export function BlogSubmissionsList() {
  const { list, status, submissions, submissionHref } = useBlogSubmissionList();
  const { data, isPlaceholderData, isPending, isError, refetch } = submissions;
  usePageWithinTotal(
    list.page,
    list.setPage,
    isPlaceholderData ? undefined : data?.pagination.total,
    BLOG_QUEUE_PAGE_SIZE,
  );

  // "In review" is the default view, so choosing it clears the filter.
  const selected = status && status !== "SUBMITTED" ? status : WAITING;
  const filtered = selected !== WAITING;

  return (
    <div className="space-y-4">
      <PageHeader title="Blog submissions" />
      <ResponsiveTable<StaffBlogSubmissionRow>
        toolbar={
          <FilterBar
            selects={[
              {
                key: "status",
                label: "Status",
                value: selected,
                options: STATUS_OPTIONS,
                onChange: (value) =>
                  list.setFilter("status", value === WAITING ? null : value),
              },
            ]}
            canClear={filtered}
            onClear={list.clear}
          />
        }
        columns={COLUMNS}
        rows={data?.submissions ?? []}
        getRowId={(row) => row.id}
        getRowHref={(row) => submissionHref(row.id)}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={
          filtered ? <NoResults onClear={list.clear} /> : <AllCaughtUp />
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
    </div>
  );
}
