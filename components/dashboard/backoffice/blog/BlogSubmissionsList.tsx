"use client";


import {
  ListPanel,
  ListRow,
  Waited,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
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

  const rows = data?.submissions ?? [];
  return (
    <div>
      <PageHeader
        title="Blog articles"
        description="Articles experts sent us, longest wait first."
      />
      <ListPanel
        filters={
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
        loading={isPending && !data}
        failed={isError && !data}
        onRetry={() => void refetch()}
        errorTitle="Submissions could not load"
        stale={isPlaceholderData}
        isEmpty={rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={list.clear} />
          ) : (
            <EmptyState
              title="Nothing to read"
              description="Articles experts send show here."
            />
          )
        }
        pagination={
          data && {
            page: data.pagination.page,
            pageSize: data.pagination.limit,
            total: data.pagination.total,
            onPageChange: list.setPage,
          }
        }
      >
        {rows.map((row) => (
          <ListRow
            key={row.id}
            href={submissionHref(row.id)}
            title={row.title}
            detail={`${row.author.name} · ${blogTopicTitle(row)} · version ${row.round}`}
            meta={
              <>
                {row.isSensitive && (
                  <StatusBadge label="Advice: admin only" tone="caution" />
                )}
                {row.status !== "SUBMITTED" && (
                  <StatusBadge {...BLOG_SUBMISSION_STATUS[row.status]} />
                )}
                <Waited since={row.submittedAt} />
              </>
            }
          />
        ))}
      </ListPanel>
    </div>
  );
}
