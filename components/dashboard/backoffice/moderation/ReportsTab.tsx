"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import {
  ListPanel,
  ListRow,
  Waited,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import type { ModerationReport } from "@/lib/backoffice/moderation-schemas";
import { moderationReportStatus } from "@/lib/labels/backoffice-labels";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { reportReasonLabel } from "@/lib/labels/report-reasons";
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

/** One report as a row: what was reported, why, against whom and by whom. */
function ReportRow({
  report,
  href,
  current,
}: Readonly<{ report: ModerationReport; href: string; current: boolean }>) {
  const title = reportTitle(report);
  const state = describeEnforcementState(report.targetUser);
  const line = lastActionLine(report);
  return (
    <ListRow
      href={href}
      current={current}
      title={title.primary}
      detail={
        <>
          {title.secondary && (
            <span className="line-clamp-2 text-foreground">
              “{title.secondary}”
            </span>
          )}
          <span className="block">
            {humanizeEnum(report.type)} · {reportReasonLabel(report.reason)} ·{" "}
            {report.reportCount}{" "}
            {report.reportCount === 1 ? "report" : "reports"}
          </span>
          <span className="block">
            Against {report.targetUser.name || report.targetUser.email} (
            {userRoleLabel(report.targetUser.role)}){state ? `, ${state}` : ""}
            {" · "}reported by{" "}
            {report.reportedBy.name || report.reportedBy.email} (
            {userRoleLabel(report.reportedBy.role)})
          </span>
          {line && (
            <span
              className={
                enforcementIncomplete(report.latestAction?.sideEffects)
                  ? "block text-destructive"
                  : "block"
              }
            >
              {line}
            </span>
          )}
        </>
      }
      meta={
        <>
          {report.status !== DEFAULT_REPORT_STATUS && (
            <StatusBadge {...moderationReportStatus(report.status)} />
          )}
          <Waited since={report.createdAt} />
        </>
      }
    />
  );
}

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

  const narrowed = filtered || status !== DEFAULT_REPORT_STATUS;
  return (
    <>
      <ListPanel
        filters={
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
            canClear={narrowed}
            onClear={clear}
          />
        }
        loading={isPending && !data}
        failed={isError && !data}
        onRetry={() => void refetch()}
        errorTitle="Reports could not load"
        stale={isPlaceholderData}
        isEmpty={rows.length === 0}
        empty={
          narrowed ? (
            <NoResults onClear={clear} />
          ) : (
            <EmptyState
              title="Nothing is reported"
              description="When someone reports a review, message or profile, it shows here."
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
        {rows.map((report, at) => (
          <ReportRow
            key={report.id}
            report={report}
            href={reportHref(report.id)}
            current={at === index}
          />
        ))}
      </ListPanel>
      <ShortcutsSheet
        open={helpOpen}
        onOpenChange={setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </>
  );
}
