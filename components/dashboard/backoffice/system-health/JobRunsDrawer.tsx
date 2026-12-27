"use client";

import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { plural } from "@/components/dashboard/backoffice/money/money-parts";
import {
  Lines,
  ListRow,
  RowsLoading,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import type { JobLine } from "@/lib/backoffice/job-health";
import type {
  JobRunMetric,
  MetricsEnvironment,
} from "@/lib/backoffice/job-run-metrics";
import type { SystemJobRow } from "@/lib/cron/job-categories";
import {
  formatDuration,
  outcomeLabel,
  summaryFields,
} from "@/lib/cron/run-display";
import { OperatorTime } from "@/lib/time/operator-time";
import type { Tone } from "@/lib/ui/tone";

export const JOB_RUNS_QUERY_KEY = ["system-job-runs"] as const;
const RUNS_SHOWN = 20;

const runSchema = z.object({
  id: z.string(),
  status: z.enum(["RUNNING", "COMPLETED", "FAILED", "CANCELLED"]),
  startedAt: z.string(),
  durationMs: z.number().nullable(),
  /** The run's verdict; null while it runs. */
  outcome: z.string().nullable(),
  result: z.unknown(),
  errorLog: z.string().nullable(),
});
type JobRun = z.infer<typeof runSchema>;
const runsSchema = z.object({ executions: z.array(runSchema) });

/** How a run ended, from its status and the outcome it recorded. */
export function runResult(run: JobRun): { label: string; tone: Tone } {
  if (run.status === "RUNNING") return { label: "Running", tone: "info" };
  if (run.status === "COMPLETED") {
    return run.outcome === "ATTENTION"
      ? { label: "Found something", tone: "caution" }
      : { label: "Worked", tone: "success" };
  }
  if (run.status === "FAILED") {
    return run.outcome === "PARTIAL"
      ? { label: "Partly failed", tone: "caution" }
      : { label: "Failed", tone: "critical" };
  }
  return { label: outcomeLabel(run.outcome) ?? "Didn’t run", tone: "neutral" };
}

/** The seven-day figures of one job, and whether it keeps to its schedule. */
function figureLines(metric: JobRunMetric): (Line | false)[] {
  const { consecutiveFailures, lastSuccessAt, p50Ms, p95Ms } = metric;
  const results = [
    `${metric.succeeded} worked`,
    metric.attention > 0 && `${metric.attention} found something`,
    metric.partial > 0 && `${metric.partial} partly failed`,
    metric.failed > 0 && `${metric.failed} failed`,
    metric.held > 0 && `${metric.held} waited for another run`,
    metric.skipped > 0 && `${metric.skipped} skipped`,
    metric.idleSkips > 0 && `${metric.idleSkips} had nothing to do`,
  ].filter(Boolean);
  return [
    [
      "Last worked",
      <OperatorTime key="at" value={lastSuccessAt} fallback="Never here" />,
    ],
    consecutiveFailures > 0 && [
      "Failing",
      `${plural(consecutiveFailures, "time")} in a row`,
    ],
    p50Ms !== null && [
      "Usually takes",
      formatDuration(p50Ms),
      p95Ms !== null && `The slowest take ${formatDuration(p95Ms)}`,
    ],
    ["Last 7 days", plural(metric.runs, "run"), results.join(", ")],
    ["Things handled", metric.itemsProcessed.toLocaleString("en-IN")],
  ];
}

function LastRuns({
  jobName,
  environment,
}: Readonly<{ jobName: string; environment: MetricsEnvironment }>) {
  const { data, isError } = useQuery({
    queryKey: [...JOB_RUNS_QUERY_KEY, jobName, environment],
    queryFn: async () => {
      const query = new URLSearchParams({
        jobId: jobName,
        limit: String(RUNS_SHOWN),
        environment,
      });
      const res = await fetch(
        `/api/staff/system-jobs/executions?${query.toString()}`,
      );
      if (!res.ok) throw new Error("Failed to load runs");
      return runsSchema.parse(await res.json()).executions;
    },
    staleTime: 15_000,
  });
  if (isError) {
    return (
      <p role="alert" className="px-5 py-4 text-sm text-rose-700">
        The runs could not be loaded.
      </p>
    );
  }
  if (!data) return <RowsLoading />;
  if (data.length === 0) {
    return (
      <p className="px-5 py-4 text-sm text-muted-foreground">
        No runs recorded.
      </p>
    );
  }
  return (
    <PanelRows>
      {data.map((run) => {
        const detail = run.errorLog
          ? `“${run.errorLog}”`
          : summaryFields(run.result, 3).join(", ");
        return (
          <ListRow
            roomy
            key={run.id}
            title={<OperatorTime value={run.startedAt} />}
            detail={
              <>
                {run.durationMs !== null && (
                  <span className="block">
                    Took {formatDuration(run.durationMs)}
                  </span>
                )}
                {detail && (
                  <span className="block whitespace-pre-wrap break-words">
                    {detail}
                  </span>
                )}
              </>
            }
            meta={<StatusBadge {...runResult(run)} />}
          />
        );
      })}
    </PanelRows>
  );
}

/** One job in full: when it runs, how it has done, its last runs, and running it now. */
export function JobRunsDrawer({
  line,
  environment,
  onRun,
  onCheck,
  onClose,
}: Readonly<{
  line: JobLine;
  environment: MetricsEnvironment;
  onRun: (job: SystemJobRow) => void;
  onCheck: () => void;
  onClose: () => void;
}>) {
  const { job, metric } = line;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-xl">
        <SheetHeader className="space-y-1 border-b border-border px-5 py-4 text-left">
          <SheetTitle>{line.name}</SheetTitle>
          <SheetDescription>
            {job?.operatorDescription
              ? `${job.operatorDescription}.`
              : "Runs recorded under this name."}
          </SheetDescription>
          {job && (
            <p
              className="text-sm text-muted-foreground"
              title={job.scheduleUtc}
            >
              {job.schedule}
            </p>
          )}
        </SheetHeader>
        <div className="flex-1">
          {metric && <Lines items={figureLines(metric)} />}
          <h3 className="border-y border-border bg-muted/50 px-4 py-1.5 text-[13px] font-medium text-muted-foreground sm:px-5">
            Last runs
          </h3>
          <LastRuns jobName={line.jobName} environment={environment} />
        </div>
        {job && (
          <SheetFooter className="sticky bottom-0 bg-background flex-col gap-2 border-t border-border px-5 py-3 sm:flex-row sm:items-center">
            {job.runBlocked && (
              <p className="flex-1 text-[13px] text-muted-foreground">
                {job.runBlocked}
              </p>
            )}
            {line.check && line.check !== "ledgers" && (
              <Button variant="outline" className="min-h-10" onClick={onCheck}>
                Run one part
              </Button>
            )}
            <Button
              className="min-h-10"
              disabled={job.runBlocked !== null}
              onClick={() => onRun(job)}
            >
              Run it now
            </Button>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
