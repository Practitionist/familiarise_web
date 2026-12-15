"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { BREACH_REPORTING_DEADLINE_HOURS } from "@/lib/backoffice/queue-predicates";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import {
  BREACH_NOTICE_CHANNELS,
  BREACH_NOTICE_CHANNEL_LABEL,
  BREACH_STEPS,
  type BreachStep,
} from "@/schemas/backoffice/data-breach";

import {
  ago,
  COMPLIANCE_PAGE_SIZE,
  getPage,
  QUEUE_VIEW_PARAM,
  QueueViewFilter,
  useInvalidate,
  type QueueView,
} from "./compliance-list";
import { RecordBreachStep } from "./RecordBreachStep";
import { ReportBreachDialog } from "./ReportBreachDialog";

const QUERY_KEY = "compliance-breaches";

export const breachSchema = z.object({
  id: z.string(),
  detectedAt: z.string(),
  boardInitialNoticeAt: z.string().nullable(),
  reportedAt: z.string().nullable(),
  rootCause: z.string(),
  dpbReference: z.string().nullable(),
  principalsNotifiedAt: z.string().nullable(),
  principalNotificationChannel: z.string().nullable(),
  affectedCount: z.number().int().nonnegative(),
});
type Breach = z.infer<typeof breachSchema>;

const HOUR_MS = 3_600_000;

const noticeChannelLabel = (value: string) => {
  const known = BREACH_NOTICE_CHANNELS.find((c) => c === value);
  return known ? BREACH_NOTICE_CHANNEL_LABEL[known] : humanizeEnum(value);
};

/** The Board's detailed report: filed, or how far it is from its 72-hour deadline. */
function reportDeadline(b: Breach) {
  if (b.reportedAt) {
    return <StatusBadge label="Report filed" tone="success" />;
  }
  const due =
    new Date(b.detectedAt).getTime() +
    BREACH_REPORTING_DEADLINE_HOURS * HOUR_MS;
  const when = formatDistanceToNow(due, { addSuffix: true });
  return due < Date.now() ? (
    <StatusBadge label={`Overdue, was due ${when}`} tone="critical" />
  ) : (
    <StatusBadge label={`Report due ${when}`} tone="warning" />
  );
}

/** When each of a breach's three duties was done; null while it is open. */
const stepTime = (b: Breach, step: BreachStep): string | null =>
  ({
    "board-notice": b.boardInitialNoticeAt,
    "board-report": b.reportedAt,
    people: b.principalsNotifiedAt,
  })[step];

const stamp = (iso: string | null) =>
  iso ? <OperatorTime value={iso} /> : "Not yet";

/** The breach table's columns; `highlight` is the row an alert email linked to. */
function breachColumns(
  highlight: string | null,
  onRecorded: () => void,
): ResponsiveColumn<Breach>[] {
  return [
    {
      key: "cause",
      header: "Breach",
      primary: true,
      cell: (b) => (
        <div>
          <p className={b.id === highlight ? "font-semibold" : "font-medium"}>
            {b.rootCause.slice(0, 80)}
          </p>
          <p className="text-xs text-muted-foreground">
            Aware <OperatorTime value={b.detectedAt} /> ({ago(b.detectedAt)}) ·{" "}
            {b.affectedCount} people
          </p>
        </div>
      ),
    },
    {
      key: "board-notice",
      header: "Board first notice",
      cell: (b) => stamp(b.boardInitialNoticeAt),
    },
    {
      key: "board-report",
      header: "Board report (72 h)",
      cell: reportDeadline,
    },
    {
      key: "people",
      header: "People notified",
      cell: (b) =>
        b.principalsNotifiedAt ? (
          <span>
            <OperatorTime value={b.principalsNotifiedAt} />
            {b.principalNotificationChannel &&
              ` · ${noticeChannelLabel(b.principalNotificationChannel)}`}
          </span>
        ) : (
          "Not yet"
        ),
    },
    {
      key: "ref",
      header: "Board reference",
      cell: (b) => b.dpbReference ?? "—",
    },
    {
      key: "actions",
      header: "",
      cell: (b) => (
        <div className="flex flex-wrap items-center gap-2">
          {b.reportedAt && b.principalsNotifiedAt && (
            <StatusBadge label="Closed" tone="neutral" />
          )}
          {BREACH_STEPS.filter((step) => !stepTime(b, step)).map((step) => (
            <RecordBreachStep
              key={step}
              breach={b}
              step={step}
              onRecorded={onRecorded}
            />
          ))}
        </div>
      ),
    },
  ];
}

/** Personal-data breaches and the three notices each one owes. */
export function BreachesTab() {
  const invalidate = useInvalidate();
  // The breach alert email links `?tab=breaches&id=…`; that row is marked.
  const highlight = useSearchParams().get("id");
  const [view, setView] = useState<QueueView>("open");
  const [page, setPage] = useState(1);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: [QUERY_KEY, view, page],
    queryFn: () =>
      getPage(
        `/api/admin/data-breaches?open=${QUEUE_VIEW_PARAM[view]}`,
        breachSchema,
        page,
      ),
    placeholderData: keepPreviousData,
  });
  const refresh = () => invalidate(QUERY_KEY);
  const columns = breachColumns(highlight, refresh);
  return (
    <div className="space-y-4">
      <ReportBreachDialog onReported={refresh} />
      <ResponsiveTable<Breach>
        columns={columns}
        rows={data?.data ?? []}
        getRowId={(b) => b.id}
        isLoading={isLoading && !data}
        error={error && !data ? error : undefined}
        onRetry={() => void refetch()}
        toolbar={
          <QueueViewFilter
            view={view}
            onChange={(next) => {
              setView(next);
              setPage(1);
            }}
          />
        }
        empty={
          <p className="py-10 text-center text-sm text-muted-foreground">
            {view === "open" ? "No open breaches." : "No closed breaches."}
          </p>
        }
      />
      <TablePagination
        className="pt-2"
        page={page}
        pageSize={COMPLIANCE_PAGE_SIZE}
        total={data?.total ?? 0}
        onPageChange={setPage}
      />
    </div>
  );
}
