"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { z } from "zod";

import { ListPanel } from "@/components/dashboard/backoffice/record-parts";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { BREACH_REPORTING_DEADLINE_HOURS } from "@/lib/backoffice/queue-predicates";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import {
  BREACH_NOTICE_CHANNELS,
  BREACH_NOTICE_CHANNEL_LABEL,
  BREACH_STEPS,
  type BreachStep,
} from "@/schemas/backoffice/data-breach";
import { cn } from "@/utils/tailwind";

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

/** One breach: what happened and where each of its three duties stands. */
function BreachRow({
  breach: b,
  highlighted,
  onRecorded,
}: Readonly<{
  breach: Breach;
  /** The row an alert email linked to. */
  highlighted: boolean;
  onRecorded: () => void;
}>) {
  const owed = BREACH_STEPS.filter((step) => !stepTime(b, step));
  return (
    <li
      aria-current={highlighted ? "true" : undefined}
      className={cn(
        "space-y-2 px-4 py-4 sm:px-5",
        highlighted && "bg-muted/60",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-60">
          <p className="break-words text-sm font-medium">{b.rootCause}</p>
          <p className="text-[13px] text-muted-foreground">
            We found out <OperatorTime value={b.detectedAt} /> (
            {ago(b.detectedAt)}) · {b.affectedCount}{" "}
            {b.affectedCount === 1 ? "person" : "people"}
          </p>
        </div>
        {reportDeadline(b)}
      </div>
      <dl className="space-y-1 text-[13px]">
        {(
          [
            ["First notice to the Board", stamp(b.boardInitialNoticeAt)],
            ["Report within 72 hours", stamp(b.reportedAt)],
            [
              "People told",
              b.principalsNotifiedAt ? (
                <>
                  <OperatorTime value={b.principalsNotifiedAt} />
                  {b.principalNotificationChannel &&
                    ` · ${noticeChannelLabel(b.principalNotificationChannel)}`}
                </>
              ) : (
                "Not yet"
              ),
            ],
            ["Board reference", b.dpbReference ?? "—"],
          ] satisfies [string, ReactNode][]
        ).map(([label, value]) => (
          <div key={label} className="flex justify-between gap-4">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words text-right">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {b.reportedAt && b.principalsNotifiedAt && (
          <StatusBadge label="Closed" tone="neutral" />
        )}
        {owed.map((step) => (
          <RecordBreachStep
            key={step}
            breach={b}
            step={step}
            onRecorded={onRecorded}
          />
        ))}
      </div>
    </li>
  );
}

/** Personal-data breaches and the three notices each one owes. */
export function BreachesTab() {
  const invalidate = useInvalidate();
  // The breach alert email links `?tab=breaches&id=…`; that row is marked.
  const highlight = useSearchParams().get("id");
  const [view, setView] = useState<QueueView>("open");
  const [page, setPage] = useState(1);
  const { data, isLoading, error, refetch, isPlaceholderData } = useQuery({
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
  const rows = data?.data ?? [];
  return (
    <div className="space-y-4">
      <ListPanel
        filters={
          <QueueViewFilter
            view={view}
            onChange={(next) => {
              setView(next);
              setPage(1);
            }}
          />
        }
        loading={isLoading && !data}
        failed={Boolean(error) && !data}
        onRetry={() => void refetch()}
        errorTitle="Breaches could not load"
        stale={isPlaceholderData}
        isEmpty={rows.length === 0}
        empty={
          <EmptyState
            title={view === "open" ? "No open breaches" : "No closed breaches"}
          />
        }
        pagination={{
          page,
          pageSize: COMPLIANCE_PAGE_SIZE,
          total: data?.total ?? 0,
          onPageChange: setPage,
        }}
      >
        {rows.map((breach) => (
          <BreachRow
            key={breach.id}
            breach={breach}
            highlighted={breach.id === highlight}
            onRecorded={refresh}
          />
        ))}
      </ListPanel>
      <div className="flex justify-end">
        <ReportBreachDialog onReported={refresh} />
      </div>
    </div>
  );
}
