import type {
  JobRunMetric,
  JobRunMetrics,
} from "@/lib/backoffice/job-run-metrics";
import {
  isReconcileJob,
  RECONCILE_JOBS,
  type ReconcileJob,
} from "@/lib/backoffice/reconcile-jobs";
import type { SystemJobRow } from "@/lib/cron/job-categories";
import type { Tone } from "@/lib/ui/tone";

/**
 * How a job is doing, as System health words it. Client-safe: types only from
 * the metrics reader.
 */
export type JobHealth =
  | "failing"
  | "overdue"
  | "paused"
  | "attention"
  | "healthy"
  | "unscheduled"
  | "no-runs";

export const JOB_HEALTH: Record<JobHealth, { label: string; tone: Tone }> = {
  failing: { label: "Failing", tone: "critical" },
  overdue: { label: "Overdue", tone: "warning" },
  paused: { label: "Paused", tone: "neutral" },
  attention: { label: "Needs attention", tone: "caution" },
  healthy: { label: "Healthy", tone: "success" },
  unscheduled: { label: "Not scheduled", tone: "neutral" },
  "no-runs": { label: "No runs here", tone: "neutral" },
};

/**
 * Failing: a run failed and none has finished since. Overdue: the job has not
 * finished inside its freshness budget, the rule the missed-run alerts use
 * (about twice its schedule). While the schedule is paused or held nothing
 * runs on its own, so a job past its budget is paused, not overdue. A job with
 * no run rows at all is unscheduled.
 */
export function jobHealth(
  metric: JobRunMetric | undefined,
  schedulePaused: boolean,
): JobHealth {
  if (!metric) return "unscheduled";
  if (metric.consecutiveFailures > 0) return "failing";
  if (metric.missed.state === "missed") {
    return schedulePaused ? "paused" : "overdue";
  }
  if (metric.lastRun?.outcome === "attention") return "attention";
  if (metric.missed.state === "ok") return "healthy";
  return metric.missed.state;
}

/** The Problems tab lists exactly these. */
export function isProblem(health: JobHealth): boolean {
  return health === "failing" || health === "overdue";
}

/** A job name as words, for a run row no registry job claims. */
export function humaniseJobName(jobName: string): string {
  const words = jobName.replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : jobName;
}

/** One table row: a registry job with its run figures, or a run name no registry job claims. */
export interface JobLine {
  key: string;
  name: string;
  job: SystemJobRow | null;
  jobName: string;
  metric: JobRunMetric | undefined;
  /** Null when the run history could not be read. */
  health: JobHealth | null;
  /** The money check that runs one bounded batch of this job. */
  check: ReconcileJob | null;
}

/** Each money check by the name its job's run rows carry. */
const CHECK_BY_JOB_NAME = new Map<string, ReconcileJob>();
for (const key of Object.keys(RECONCILE_JOBS)) {
  if (isReconcileJob(key)) {
    CHECK_BY_JOB_NAME.set(RECONCILE_JOBS[key].lockName, key);
  }
}

/** Every registry job with its figures, then the run names outside the registry. */
export function jobLines(
  jobs: SystemJobRow[],
  metrics: JobRunMetrics | null,
  schedulePaused: boolean,
): JobLine[] {
  const byName = new Map(metrics?.jobs.map((m) => [m.jobName, m]));
  const claimed = new Set(jobs.map((job) => job.jobName));
  const health = (metric: JobRunMetric | undefined) =>
    metrics ? jobHealth(metric, schedulePaused) : null;
  return [
    ...jobs.map((job) => {
      const metric = byName.get(job.jobName);
      return {
        key: job.id,
        name: job.title,
        job,
        jobName: job.jobName,
        metric,
        health: health(metric),
        check: CHECK_BY_JOB_NAME.get(job.jobName) ?? null,
      };
    }),
    ...(metrics?.jobs ?? [])
      .filter((metric) => !claimed.has(metric.jobName))
      .map((metric) => ({
        key: metric.jobName,
        name: humaniseJobName(metric.jobName),
        job: null,
        jobName: metric.jobName,
        metric,
        health: health(metric),
        check: null,
      })),
  ];
}

/** The Problems tab's rows: failing jobs first, most failures first, then the overdue ones by name; a paused job is neither. */
export function problemLines(lines: JobLine[]): JobLine[] {
  return lines
    .filter((line) => line.health !== null && isProblem(line.health))
    .sort(
      (a, b) =>
        (b.metric?.consecutiveFailures ?? 0) -
          (a.metric?.consecutiveFailures ?? 0) || a.name.localeCompare(b.name),
    );
}
