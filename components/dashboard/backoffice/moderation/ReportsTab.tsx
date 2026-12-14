"use client";

import { formatDistanceToNow } from "date-fns";
import { useRouter } from "next/navigation";
import { useState } from "react";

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
import type { ModerationReport } from "@/lib/backoffice/moderation-schemas";
import { moderationReportStatus } from "@/lib/labels/backoffice-labels";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { reportReasonLabel } from "@/lib/labels/report-reasons";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";

import {
  actorName,
  describeEnforcementState,
  enforcementIncomplete,
  humaniseActionType,
  reportTitle,
} from "./report-display";
import {
  DEFAULT_REPORT_STATUS,
  REPORTS_PAGE_SIZE,
  useReportsList,
} from "./useReportsList";

const ALL_TYPES = "ALL";

const STATUS_OPTIONS = [
  { value: "PENDING", label: "Pending" },
  { value: "UNDER_REVIEW", label: "Under review" },
  { value: "ESCALATED", label: "Escalated" },
  { value: "ACTION_TAKEN", label: "Action taken" },
  { value: "DISMISSED", label: "Dismissed" },
];

const TYPE_OPTIONS = [
  { value: ALL_TYPES, label: "All types" },
  { value: "REVIEW", label: "Review" },
  { value: "PROFILE", label: "Profile" },
  { value: "MESSAGE", label: "Message" },
  { value: "DOCUMENT", label: "Document" },
  { value: "OTHER", label: "Other" },
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next report" },
  { keys: "k", does: "Previous report" },
  { keys: "Enter", does: "Open the report" },
  { keys: "?", does: "Show this list" },
];

/** What the last action was, or that the chat half of it did not apply. */
function lastActionLine(report: ModerationReport): string | null {
  const latest = report.latestAction;
  if (!latest || report.actionCount === 0) return null;
  if (enforcementIncomplete(latest.sideEffects)) {
    return "Enforcement incomplete";
  }
  return `${humaniseActionType(latest.actionType)} by ${actorName(latest.takenBy)}`;
}

const COLUMNS: ResponsiveColumn<ModerationReport>[] = [
  {
    key: "what",
    header: "Reported",
    primary: true,
    cell: (report) => {
      const title = reportTitle(report);
      const state = describeEnforcementState(report.targetUser);
      return (
        <span className="block min-w-0 space-y-0.5">
          <span className="flex flex-wrap items-center gap-2">
            <StatusBadge label={humanizeEnum(report.type)} tone="neutral" />
            <span className="font-medium">{title.primary}</span>
          </span>
          {title.secondary && (
            <span className="line-clamp-1 block text-xs font-normal text-muted-foreground">
              {title.secondary}
            </span>
          )}
          <span className="block text-xs font-normal text-muted-foreground">
            Against {report.targetUser.name || report.targetUser.email} (
            {userRoleLabel(report.targetUser.role)}){state ? `, ${state}` : ""}
          </span>
        </span>
      );
    },
  },
  {
    key: "reportedBy",
    header: "Reported by",
    cell: (report) => (
      <>
        {report.reportedBy.name || report.reportedBy.email}
        <span className="block text-xs text-muted-foreground">
          {userRoleLabel(report.reportedBy.role)}
        </span>
      </>
    ),
  },
  {
    key: "reason",
    header: "Reason",
    cell: (report) => reportReasonLabel(report.reason),
  },
  {
    key: "reports",
    header: "Reports",
    className: "tabular-nums",
    cell: (report) => report.reportCount,
  },
  {
    key: "age",
    header: "Age",
    className: "whitespace-nowrap",
    cell: (report) => (
      <>
        {formatDistanceToNow(new Date(report.createdAt))}
        <OperatorTime
          value={report.createdAt}
          className="block text-xs text-muted-foreground"
        />
      </>
    ),
  },
  {
    key: "status",
    header: "Status",
    cell: (report) => {
      const line = lastActionLine(report);
      return (
        <>
          <StatusBadge {...moderationReportStatus(report.status)} />
          {line && (
            <span
              className={`mt-1 block text-xs ${
                enforcementIncomplete(report.latestAction?.sideEffects)
                  ? "text-destructive"
                  : "text-muted-foreground"
              }`}
            >
              {line}
            </span>
          )}
        </>
      );
    },
  },
];

/** The reports queue: longest waiting first, each row opening the report's own page. */
export function ReportsTab() {
  const router = useRouter();
  const { list, status, type, reports, rows, filtered, reportHref } =
    useReportsList();
  const [cursor, setCursor] = useState(-1);
  const [helpOpen, setHelpOpen] = useState(false);

  const { data, isPlaceholderData, isPending, isError, refetch } = reports;
  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    isPlaceholderData ? undefined : data?.pagination.total,
    REPORTS_PAGE_SIZE,
  );

  const index = Math.min(cursor, rows.length - 1);
  useListKeyboardNav({
    count: rows.length,
    index,
    onMove: setCursor,
    onOpen: (at) => router.push(reportHref(rows[at].id)),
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
      <ResponsiveTable<ModerationReport>
        toolbar={
          <FilterBar
            search={{
              label: "Search reports",
              placeholder: "Search reports",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "type",
                label: "Type",
                value: type ?? ALL_TYPES,
                options: TYPE_OPTIONS,
                onChange: (value) =>
                  list.setFilter("type", value === ALL_TYPES ? null : value),
              },
              {
                key: "status",
                label: "Status",
                value: status,
                options: STATUS_OPTIONS,
                onChange: (value) =>
                  list.setFilter(
                    "status",
                    value === DEFAULT_REPORT_STATUS ? null : value,
                  ),
              },
            ]}
            canClear={filtered || status !== DEFAULT_REPORT_STATUS}
            onClear={clear}
          />
        }
        columns={COLUMNS}
        rows={rows}
        getRowId={(report) => report.id}
        getRowHref={(report) => reportHref(report.id)}
        currentRowId={cursorRow?.id ?? null}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={
          filtered || status !== DEFAULT_REPORT_STATUS ? (
            <NoResults onClear={clear} />
          ) : (
            <AllCaughtUp />
          )
        }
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
