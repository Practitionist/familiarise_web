"use client";

import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { AdminRunRequests } from "@/components/dashboard/AdminRunRequests";
import { ReasonDialog } from "@/components/dashboard/backoffice/money/ReasonDialog";
import { useOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  JOB_RUNS_QUERY_KEY,
  JobRunsDrawer,
} from "@/components/dashboard/backoffice/system-health/JobRunsDrawer";
import {
  RECONCILE_QUERY_KEY,
  useReconcileOverview,
} from "@/components/dashboard/backoffice/system-health/system-health-queries";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { AllCaughtUp, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useToast } from "@/hooks/use-toast";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { useListParams } from "@/hooks/useListParams";
import {
  MANUAL_RUN_WARNING,
  MANUAL_RUN_WORDS,
} from "@/lib/backoffice/manual-run-words";
import { reconcileCheckWord } from "@/lib/backoffice/reconcile-jobs";
import {
  JOB_HEALTH,
  jobLines,
  problemLines,
  type JobLine,
} from "@/lib/backoffice/job-health";
import type {
  JobRunMetric,
  JobRunMetrics,
  MetricsEnvironment,
} from "@/lib/backoffice/job-run-metrics";
import { ledgerCheck } from "@/lib/backoffice/ledger-check";
import type { SystemJobRow } from "@/lib/cron/job-categories";
import {
  isStandDownOutcome,
  outcomeLabel,
  scalarFields,
} from "@/lib/cron/run-display";
import { OperatorTime } from "@/lib/time/operator-time";
import { reconcileFeedbackSchema } from "@/schemas/backoffice/reconciliation";

/** The newest moment the job ran or was skipped for having no work. */
function lastRunAt(metric: JobRunMetric | undefined): string | null {
  // Both are ISO instants, so the later one is the greater string.
  return [metric?.lastRun?.at, metric?.lastSuccessAt].reduce<string | null>(
    (latest, at) => (at && (latest === null || at > latest) ? at : latest),
    null,
  );
}

function TimeWithAge({
  value,
  fallback,
}: Readonly<{ value: string | null; fallback: string }>) {
  if (!value) return <>{fallback}</>;
  return (
    <span className="whitespace-nowrap">
      <OperatorTime value={value} />{" "}
      <span className="text-xs text-muted-foreground">
        ({formatDistanceToNow(new Date(value))} ago)
      </span>
    </span>
  );
}

function JobName({ line }: Readonly<{ line: JobLine }>) {
  return (
    <div>
      <p className="font-medium">{line.name}</p>
      {line.job?.operatorDescription && (
        <p className="text-xs text-muted-foreground">
          {line.job.operatorDescription}
        </p>
      )}
    </div>
  );
}

function RunNowButton({
  job,
  running,
  onRun,
}: Readonly<{ job: SystemJobRow; running: boolean; onRun: () => void }>) {
  if (job.runBlocked) {
    return (
      <TooltipProvider delayDuration={150}>
        <Tooltip>
          <TooltipTrigger asChild>
            {/* aria-disabled, not disabled: a disabled button is unfocusable and fires no pointer events, so the tooltip would never show. */}
            <Button
              size="sm"
              variant="outline"
              aria-disabled="true"
              className="cursor-not-allowed opacity-50"
            >
              Run now
            </Button>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs text-xs">
            {job.runBlocked}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }
  return (
    <Button size="sm" variant="outline" onClick={onRun} disabled={running}>
      {running ? "Running…" : "Run now"}
    </Button>
  );
}

const NAME_COLUMN: ResponsiveColumn<JobLine> = {
  key: "job",
  header: "Job",
  primary: true,
  cell: (line) => <JobName line={line} />,
};

const PROBLEM_COLUMNS: ResponsiveColumn<JobLine>[] = [
  NAME_COLUMN,
  {
    key: "lastSuccess",
    header: "Last success",
    cell: (line) => (
      <TimeWithAge
        value={line.metric?.lastSuccessAt ?? null}
        fallback="None recorded"
      />
    ),
  },
  {
    key: "failures",
    header: "Failures in a row",
    className: "tabular-nums",
    cell: (line) => line.metric?.consecutiveFailures ?? 0,
  },
  {
    key: "error",
    header: "Last error",
    cell: (line) =>
      line.metric?.lastError ? (
        <span
          title={line.metric.lastError}
          className="line-clamp-2 max-w-sm break-words text-xs text-muted-foreground"
        >
          {line.metric.lastError}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">
          Has not finished on schedule
        </span>
      ),
  },
];

const ALL_COLUMNS: ResponsiveColumn<JobLine>[] = [
  NAME_COLUMN,
  {
    key: "schedule",
    header: "Schedule",
    cell: (line) =>
      line.job ? (
        <span title={line.job.scheduleUtc}>{line.job.schedule}</span>
      ) : (
        "—"
      ),
  },
  {
    key: "lastRun",
    header: "Last run",
    cell: (line) => (
      <TimeWithAge value={lastRunAt(line.metric)} fallback="None recorded" />
    ),
  },
  {
    key: "status",
    header: "Status",
    cell: (line) =>
      line.health ? (
        <StatusBadge {...JOB_HEALTH[line.health]} size="sm" />
      ) : (
        "—"
      ),
  },
];

/** What a finished run's toast says under its title. */
function runSummary(
  failed: boolean,
  counts: string[],
  outcome: string | null,
): string {
  if (failed) {
    return "The run did not finish cleanly. Open the job's runs for the error.";
  }
  if (counts.length > 0) return counts.join(" | ");
  return outcome ?? "Job finished";
}

interface SystemJobsPanelProps {
  /** `problems` lists the failing and overdue jobs; `all` lists every job. */
  view: "problems" | "all";
  /** Built on the server from the cleanup registry. */
  jobs: SystemJobRow[];
  /** Null when the run history could not be read; Run now still works. */
  metrics: JobRunMetrics | null;
  /** Every figure and run list reads only this environment's runs. */
  environment: MetricsEnvironment;
  /** Scheduled jobs are paused or held, so a job past its budget is paused, not a problem. */
  schedulePaused: boolean;
}

/**
 * System health's two job tables. Run now posts to the audited run route with
 * a reason, and a money job also asks for a typed phrase. A check asks for its job's word.
 */
export function SystemJobsPanel({
  view,
  jobs,
  metrics,
  environment,
  schedulePaused,
}: Readonly<SystemJobsPanelProps>) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { q, setQ } = useListParams();
  const [runningJobs, setRunningJobs] = useState<Set<string>>(new Set());
  const [requestsKey, setRequestsKey] = useState(0);
  const [confirmJob, setConfirmJob] = useState<SystemJobRow | null>(null);
  // One key per Run click; a retry from the same dialog reuses it, so the server returns the same request.
  const [runKey, setRunKey] = useState("");
  const [viewing, setViewing] = useState<JobLine | null>(null);
  const [checking, setChecking] = useState<JobLine | null>(null);

  const reconcile = useReconcileOverview();
  const ledger = ledgerCheck(reconcile.data?.ledgerReport ?? null);
  const check = useOpsDoor({
    success: (data) => {
      const batch = reconcileFeedbackSchema.safeParse(data).data?.batch;
      if (!batch) return "Check finished";
      return batch.full
        ? `Checked a full batch of ${batch.limit}; more may remain, so run it again`
        : `Checked ${batch.processed}`;
    },
    invalidate: [RECONCILE_QUERY_KEY, JOB_RUNS_QUERY_KEY],
    onDone: () => {
      setChecking(null);
      router.refresh();
    },
  });

  const lines = useMemo(
    () => jobLines(jobs, metrics, schedulePaused),
    [jobs, metrics, schedulePaused],
  );
  const jobTitles = useMemo(
    () => Object.fromEntries(jobs.map((job) => [job.id, job.title])),
    [jobs],
  );

  const handleRunJob = async (
    job: SystemJobRow,
    reason: string,
    idempotencyKey: string,
    typed: string | undefined,
  ) => {
    setRunningJobs((prev) => new Set(prev).add(job.id));
    try {
      // A job with a word needs a fresh sign-in; this asks for it and sends the run again.
      const response = await fetchWithReauth("/api/admin/system-jobs/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jobId: job.id,
          reason,
          idempotencyKey,
          ...(typed ? { confirm: typed } : {}),
        }),
      });
      const result = await response.json();
      const runOutcome = response.headers.get("x-run-outcome");

      if (!response.ok && isStandDownOutcome(runOutcome)) {
        toast({
          title: `${job.title} ${outcomeLabel(runOutcome)?.toLowerCase() ?? "skipped"}`,
          description: result.error ?? "The job did not run.",
        });
        return;
      }
      if (!response.ok) {
        // Shown inside the dialog, which stays open.
        throw new Error(result.error || "The job could not be run.");
      }
      // A long job answers before it finishes; its status shows under Run requests.
      if (result.dispatched) {
        if (result.requestId) setRequestsKey((key) => key + 1);
        toast({
          title: `${job.title} ${result.accepted ? "queued" : "started"}`,
          description: result.message,
        });
        return;
      }

      const outcome = outcomeLabel(runOutcome);
      const counts = scalarFields(result, 5);
      const failed = outcome === "Failed" || outcome === "Partial";
      toast({
        title: `${job.title} ${outcome?.toLowerCase() ?? "completed"}`,
        description: runSummary(failed, counts, outcome),
        variant: failed ? "destructive" : "default",
      });
      if (result.alreadyPaidCount > 0) {
        toast({
          title: `${result.alreadyPaidCount} earnings were already paid out when their dispute was lost`,
          description: "Recover each one by hand.",
          variant: "destructive",
        });
      }
    } finally {
      setRunningJobs((prev) => {
        const next = new Set(prev);
        next.delete(job.id);
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: [...JOB_RUNS_QUERY_KEY] });
      // The tables are server-read; this re-reads them with the new run.
      router.refresh();
    }
  };

  const openRun = (job: SystemJobRow) => {
    // Random v4, not newId(): an idempotency key.
    setRunKey(crypto.randomUUID());
    setConfirmJob(job);
  };

  const checkLabel = (line: JobLine): string =>
    line.check === "ledgers" && ledger ? ledger.action : "Run check now";

  const actions = (line: JobLine, withRuns: boolean) => (
    <span className="inline-flex flex-wrap items-center justify-end gap-2">
      {line.check && (
        <Button size="sm" variant="outline" onClick={() => setChecking(line)}>
          {checkLabel(line)}
        </Button>
      )}
      {line.job && (
        <RunNowButton
          job={line.job}
          running={runningJobs.has(line.job.id)}
          onRun={() => line.job && openRun(line.job)}
        />
      )}
      {withRuns && (
        <Button size="sm" variant="ghost" onClick={() => setViewing(line)}>
          View runs
        </Button>
      )}
    </span>
  );

  const problems = problemLines(lines);
  const runWord = confirmJob ? MANUAL_RUN_WORDS[confirmJob.id] : undefined;
  const checkWord = checking?.check
    ? reconcileCheckWord(checking.check)
    : undefined;

  const search = q.trim().toLowerCase();
  const matching = search
    ? lines.filter((line) =>
        [line.name, line.jobName, line.job?.operatorDescription ?? ""].some(
          (text) => text.toLowerCase().includes(search),
        ),
      )
    : lines;

  const historyUnread = metrics === null && (
    <p role="alert" className="text-sm text-muted-foreground">
      Run history could not be read. Run now still works.
    </p>
  );

  return (
    <div className="space-y-4">
      <AdminRunRequests refreshKey={requestsKey} jobTitles={jobTitles} />
      {historyUnread}
      {view === "problems" ? (
        metrics !== null && (
          <ResponsiveTable<JobLine>
            columns={PROBLEM_COLUMNS}
            rows={problems}
            getRowId={(line) => line.key}
            rowActions={(line) => actions(line, true)}
            empty={<AllCaughtUp title="All jobs healthy" />}
          />
        )
      ) : (
        <ResponsiveTable<JobLine>
          columns={ALL_COLUMNS}
          rows={matching}
          getRowId={(line) => line.key}
          onRowClick={setViewing}
          rowActions={(line) => actions(line, false)}
          toolbar={
            <FilterBar
              search={{ label: "Search jobs", value: q, onChange: setQ }}
              onClear={() => setQ("")}
            />
          }
          empty={
            <NoResults
              title="No job matches this search"
              onClear={() => setQ("")}
            />
          }
        />
      )}

      {viewing && (
        <JobRunsDrawer
          open
          onOpenChange={(open) => !open && setViewing(null)}
          name={viewing.name}
          description={viewing.job?.operatorDescription ?? null}
          schedule={
            viewing.job
              ? { ist: viewing.job.schedule, utc: viewing.job.scheduleUtc }
              : null
          }
          jobName={viewing.jobName}
          metric={viewing.metric}
          environment={environment}
          note={
            viewing.check === "ledgers" &&
            reconcile.data?.ledgerReport &&
            ledger ? (
              <>
                Latest full ledger check:{" "}
                <OperatorTime value={reconcile.data.ledgerReport.runAt} />,{" "}
                {ledger.verdict}.
              </>
            ) : undefined
          }
        />
      )}

      {confirmJob && (
        <ConfirmDialog
          key={confirmJob.id}
          open
          onOpenChange={(open) => !open && setConfirmJob(null)}
          title={`Run ${confirmJob.title} now?`}
          description={[
            confirmJob.operatorDescription
              ? `${confirmJob.operatorDescription}.`
              : null,
            `Schedule: ${confirmJob.schedule}.`,
          ]
            .filter(Boolean)
            .join(" ")}
          confirmLabel="Run now"
          tone={confirmJob.confirmPhrase ? "destructive" : "default"}
          requireReason={{ label: "Why run it by hand?" }}
          requireTyped={confirmJob.confirmPhrase ?? undefined}
          warning={runWord && MANUAL_RUN_WARNING[runWord]}
          onConfirm={async ({ reason, typed }) => {
            await handleRunJob(confirmJob, reason ?? "", runKey, typed);
            setConfirmJob(null);
          }}
        />
      )}

      <ReasonDialog
        open={checking !== null}
        onOpenChange={(open) => !open && setChecking(null)}
        title={`${checking ? checkLabel(checking) : "Run check now"}: ${checking?.name ?? ""}`}
        description="Runs one batch. Repeat to continue unfinished work."
        confirmLabel="Run"
        pending={check.isPending}
        requireTyped={checkWord}
        warning={checkWord && MANUAL_RUN_WARNING[checkWord]}
        onConfirm={(reason, typed) =>
          checking?.check &&
          check.mutate({
            url: `/api/admin/reconcile/${checking.check}`,
            body: { reason, ...(typed ? { confirm: typed } : {}) },
          })
        }
      />
    </div>
  );
}
