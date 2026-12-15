"use client";

import { formatDistanceToNow } from "date-fns";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { AllCaughtUp, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";
import {
  VERIFICATION_STATUS,
  verificationStatus,
} from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";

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

const COLUMNS: ResponsiveColumn<VerificationItem>[] = [
  {
    key: "applicant",
    header: "Applicant",
    primary: true,
    cell: (application) => (
      <PersonCell
        person={{
          name: application.consultant.name,
          email: application.consultant.email,
        }}
      />
    ),
  },
  {
    key: "appliedAs",
    header: "Applied as",
    cell: (application) => (
      <>
        {application.consultant.domain || "No field chosen"}
        {application.consultant.headline && (
          <span className="line-clamp-1 block text-xs text-muted-foreground">
            {application.consultant.headline}
          </span>
        )}
      </>
    ),
  },
  {
    key: "submitted",
    header: "Submitted",
    className: "whitespace-nowrap",
    cell: (application) => (
      <>
        {formatDistanceToNow(new Date(application.submittedAt))} ago
        <OperatorTime
          value={application.submittedAt}
          className="block text-xs text-muted-foreground"
        />
      </>
    ),
  },
  {
    key: "documents",
    header: "Documents",
    className: "tabular-nums",
    cell: (application) => application.documents.length,
  },
  {
    key: "status",
    header: "Status",
    cell: (application) => (
      <StatusBadge {...verificationStatus(application.status)} />
    ),
  },
];

/** Expert applications, longest waiting first, each row opening the application's own page. */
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
    <div className="space-y-4">
      <ResponsiveTable<VerificationItem>
        toolbar={
          <FilterBar
            search={{
              label: "Search applicants",
              placeholder: "Search by name or email",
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
        columns={COLUMNS}
        rows={rows}
        getRowId={(application) => application.id}
        getRowHref={(application) => applicationHref(application.id)}
        currentRowId={cursorRow?.id ?? null}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={filtered ? <NoResults onClear={clear} /> : <AllCaughtUp />}
      />
      {/* Kept mounted on an empty page, so the queue can always page back. */}
      {data && data.pagination.total > 0 && (
        <TablePagination
          page={data.pagination.page}
          pageSize={data.pagination.limit}
          total={data.pagination.total}
          onPageChange={list.setPage}
        />
      )}
      <ShortcutsSheet
        open={helpOpen}
        onOpenChange={setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </div>
  );
}
