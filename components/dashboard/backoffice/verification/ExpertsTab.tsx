"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import {
  Initials,
  ListPanel,
  ListRow,
  Waited,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";
import {
  VERIFICATION_STATUS,
  verificationStatus,
} from "@/lib/labels/backoffice-labels";

import {
  VERIFICATION_PAGE_SIZE,
  useVerificationList,
} from "./useVerificationList";

/** The queue the Verification badge counts, and so the list's default view. */
const DEFAULT_STATUS = "PENDING";

const STATUS_OPTIONS = Object.entries(VERIFICATION_STATUS).map(
  ([value, { label }]) => ({ value, label }),
);

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next application" },
  { keys: "k", does: "Previous application" },
  { keys: "Enter", does: "Open the application" },
  { keys: "?", does: "Show this list" },
];

/** The applicant in a line: the field they applied in and what they sent. */
function appliedAs(application: VerificationItem) {
  const { domain, headline } = application.expert;
  const count = application.documents.length;
  return [
    domain || "No field chosen",
    headline,
    `${count} ${count === 1 ? "document" : "documents"}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Expert applications, longest waiting first, each row opening its own page. */
export function ExpertsTab() {
  const router = useRouter();
  const { list, status, applications, rows, filtered, applicationHref } =
    useVerificationList();
  const [cursor, setCursor] = useState(-1);
  const [helpOpen, setHelpOpen] = useState(false);

  const { data, isPlaceholderData, isPending, isError, refetch } = applications;
  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    isPlaceholderData ? undefined : data?.pagination.total,
    VERIFICATION_PAGE_SIZE,
  );

  const index = Math.min(cursor, rows.length - 1);
  useListKeyboardNav({
    count: rows.length,
    index,
    onMove: setCursor,
    onOpen: (at) => router.push(applicationHref(rows[at].id)),
    keys: { "?": () => setHelpOpen(true) },
    resetKey: listViewKey(list),
  });

  const clear = () => {
    setCursor(-1);
    list.clear();
  };
  const cursorRow = index >= 0 ? rows[index] : undefined;

  return (
    <>
      <ListPanel
        filters={
          <FilterBar
            search={{
              label: "Search applicants",
              placeholder: "Name or email",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "status",
                label: "Status",
                value: status ?? DEFAULT_STATUS,
                options: STATUS_OPTIONS,
                onChange: (value) =>
                  list.setFilter(
                    "status",
                    value === DEFAULT_STATUS ? null : value,
                  ),
              },
            ]}
            canClear={filtered}
            onClear={clear}
          />
        }
        loading={isPending && !data}
        failed={isError && !data}
        onRetry={() => void refetch()}
        errorTitle="Applications could not load"
        stale={isPlaceholderData}
        isEmpty={rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={clear} />
          ) : (
            <EmptyState
              title="Nobody is waiting"
              description="New applications show here."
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
        {rows.map((application, at) => {
          const name = application.expert.name || application.expert.email;
          return (
            <ListRow
              key={application.id}
              href={applicationHref(application.id)}
              current={at === index}
              lead={<Initials name={name} />}
              title={name}
              detail={
                <>
                  <span className="block">{application.expert.email}</span>
                  <span className="block">{appliedAs(application)}</span>
                </>
              }
              meta={
                <>
                  {application.status !== DEFAULT_STATUS && (
                    <StatusBadge
                      {...verificationStatus(application.status)}
                    />
                  )}
                  <Waited since={application.submittedAt} />
                </>
              }
            />
          );
        })}
      </ListPanel>
      <ShortcutsSheet
        open={helpOpen}
        onOpenChange={setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </>
  );
}
