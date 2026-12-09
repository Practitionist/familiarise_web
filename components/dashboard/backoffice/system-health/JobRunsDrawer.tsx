"use client";

import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { z } from "zod";

import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  JobRunMetric,
  MetricsEnvironment,
} from "@/lib/backoffice/job-run-metrics";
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
  result: z.unknown(),
  errorLog: z.string().nullable(),
});
type JobRun = z.infer<typeof runSchema>;
const runsSchema = z.object({ executions: z.array(runSchema) });

const outcomeOf = (run: JobRun): unknown =>
  z.object({ outcome: z.unknown() }).safeParse(run.result).data?.outcome;

/** How a run ended, from its status and the outcome it recorded. */
export function runResult(run: JobRun): { label: string; tone: Tone } {
  const outcome = outcomeOf(run);
  if (run.status === "RUNNING") return { label: "Running", tone: "info" };
  if (run.status === "COMPLETED") {
    return outcome === "attention"
      ? { label: "Needs attention", tone: "caution" }
      : { label: "Completed", tone: "success" };
  }
  if (run.status === "FAILED") {
    return outcome === "partial"
      ? { label: "Partial", tone: "caution" }
      : { label: "Failed", tone: "critical" };
  }
  return { label: outcomeLabel(outcome) ?? "Stood down", tone: "neutral" };
}

const WINDOW: Record<JobRunMetric["missed"]["state"], string> = {
  ok: "On time",
  missed: "Overdue",
  unscheduled: "Not scheduled",
  "no-runs": "No runs here",
};

function duration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** The seven-day run figures of one job. */
function RunFigures({ metric }: Readonly<{ metric: JobRunMetric }>) {
  const figures: [string, string][] = [
    ["Runs", String(metric.runs)],
    ["Succeeded", String(metric.succeeded)],
    ["Needs attention", String(metric.attention)],
    ["Partial", String(metric.partial)],
    ["Failed", String(metric.failed)],
    ["Held / skipped", `${metric.held} / ${metric.skipped}`],
    ["Skipped with no work", String(metric.idleSkips)],
    ["Typical run time", duration(metric.p50Ms)],
    ["Slow run time (95th percentile)", duration(metric.p95Ms)],
    ["Items processed", String(metric.itemsProcessed)],
    ["On schedule", WINDOW[metric.missed.state]],
  ];
  return (
    <details className="rounded-lg border border-border p-3 text-sm">
      <summary className="cursor-pointer font-medium">
        Run figures, last 7 days
      </summary>
      <dl className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5">
        {figures.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-right tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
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
      <p role="alert" className="text-sm text-destructive">
        The runs could not be loaded.
      </p>
    );
  }
  if (!data) {
    return <p className="text-sm text-muted-foreground">Loading runs…</p>;
  }
  if (data.length === 0) {
    return <p className="text-sm text-muted-foreground">No runs recorded.</p>;
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Time</TableHead>
          <TableHead className="text-right">Duration</TableHead>
          <TableHead>Result</TableHead>
          <TableHead>Error</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {data.map((run) => {
          const detail =
            run.errorLog ?? summaryFields(run.result, 3).join(", ");
          return (
            <TableRow key={run.id}>
              <TableCell className="whitespace-nowrap text-xs">
                <OperatorTime value={run.startedAt} />
              </TableCell>
              <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
                {run.durationMs === null ? "—" : formatDuration(run.durationMs)}
              </TableCell>
              <TableCell>
                <StatusBadge {...runResult(run)} size="sm" />
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {detail ? (
                  <span title={detail} className="line-clamp-2 break-words">
                    {detail}
                  </span>
                ) : (
                  "—"
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/** One job's last runs, its schedule and its seven-day figures. */
export function JobRunsDrawer({
  open,
  onOpenChange,
  name,
  description,
  schedule,
  jobName,
  metric,
  environment,
  note,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  description: string | null;
  /** The schedule in IST and, for the hover, in UTC; null for a run name no job claims. */
  schedule: { ist: string; utc: string } | null;
  jobName: string;
  metric: JobRunMetric | undefined;
  environment: MetricsEnvironment;
  /** A line about the job from outside its run rows, e.g. the latest ledger check. */
  note?: ReactNode;
}>) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full space-y-4 overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>{name}</SheetTitle>
          <SheetDescription>
            {description ? `${description}.` : "Runs recorded under this name."}
          </SheetDescription>
        </SheetHeader>
        {schedule && (
          <p className="text-sm text-muted-foreground" title={schedule.utc}>
            {schedule.ist}
          </p>
        )}
        {note && <p className="text-sm">{note}</p>}
        {metric && <RunFigures metric={metric} />}
        <LastRuns jobName={jobName} environment={environment} />
      </SheetContent>
    </Sheet>
  );
}
