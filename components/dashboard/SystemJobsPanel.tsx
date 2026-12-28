"use client";

import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNowStrict } from "date-fns";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { z } from "zod";

import { AdminRunRequests } from "@/components/dashboard/AdminRunRequests";
import {
  plural,
  RowButton,
} from "@/components/dashboard/backoffice/money/money-parts";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import {
  CheckDialog,
  RunJobDialog,
} from "@/components/dashboard/backoffice/system-health/JobDialogs";
import {
  JOB_RUNS_QUERY_KEY,
  JobRunsDrawer,
} from "@/components/dashboard/backoffice/system-health/JobRunsDrawer";
import { MoneyCheckPanel } from "@/components/dashboard/backoffice/system-health/MoneyCheckPanel";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { useListParams } from "@/hooks/useListParams";
import { useToast } from "@/hooks/use-toast";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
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
import {
  JOB_CATEGORIES,
  JOB_CATEGORY_LABEL,
  type SystemJobRow,
} from "@/lib/cron/job-categories";
import {
  isStandDownOutcome,
  outcomeLabel,
  scalarFields,
} from "@/lib/cron/run-display";

/** The newest moment the job ran or was skipped for having no work. */
function lastRunAt(metric: JobRunMetric | undefined): string | null {
  // Both are ISO instants, so the later one is the greater string.
  return [metric?.lastRun?.at, metric?.lastSuccessAt].reduce<string | null>(
    (latest, at) => (at && (latest === null || at > latest) ? at : latest),
    null,
  );
}

const ago = (value: string) =>
  `${formatDistanceToNowStrict(new Date(value))} ago`;

const upperFirst = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** Why a job is on the Problems list, and when it last worked. */
function ProblemFacts({ line }: Readonly<{ line: JobLine }>) {
  const { metric, job } = line;
  const failures = metric?.consecutiveFailures ?? 0;
  const lastSuccess = metric?.lastSuccessAt ?? null;
  const parts = [
    failures > 0 &&
      `failed ${plural(failures, "time")}${failures > 1 ? " in a row" : ""}`,
    lastSuccess ? `last worked ${ago(lastSuccess)}` : "never worked here",
    failures === 0 && job && `it should run ${lowerFirst(job.schedule)}`,
  ].filter(Boolean);
  return (
    <>
      <span className="block">{upperFirst(parts.join(" · "))}</span>
      {metric?.lastError && (
        <span className="line-clamp-3 block">“{metric.lastError}”</span>
      )}
    </>
  );
}

const lowerFirst = (text: string) =>
  text.charAt(0).toLowerCase() + text.slice(1);

/** What a job is about, when it runs and when it last did. */
function JobFacts({ line }: Readonly<{ line: JobLine }>) {
  const { job, metric } = line;
  const last = lastRunAt(metric);
  return [
    job?.title,
    job && JOB_CATEGORY_LABEL[job.category],
    job?.schedule,
    last ? `last ran ${ago(last)}` : "no run recorded",
  ]
    .filter(Boolean)
    .join(" · ");
}

function JobRow({
  line,
  problem,
  onOpen,
}: Readonly<{ line: JobLine; problem: boolean; onOpen: () => void }>) {
  return (
    <ListRow
      roomy
      title={
        <RowButton onClick={onOpen}>
          {problem ? line.name : (line.job?.operatorDescription ?? line.name)}
        </RowButton>
      }
      detail={
        problem ? (
          <>
            {line.job?.operatorDescription && (
              <span className="block">{line.job.operatorDescription}</span>
            )}
            <ProblemFacts line={line} />
          </>
        ) : (
          <JobFacts line={line} />
        )
      }
      meta={line.health && <StatusBadge {...JOB_HEALTH[line.health]} />}
    />
  );
}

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
  /** `problems` lists the failing and late jobs; `all` lists every job. */
  view: "problems" | "all";
  /** Built on the server from the cleanup registry. */
  jobs: SystemJobRow[];
  /** Null when the run history could not be read; a job can still be run. */
  metrics: JobRunMetrics | null;
  /** Every figure and run list reads only this environment's runs. */
  environment: MetricsEnvironment;
  /** Scheduled jobs are paused or held, so a job past its budget is paused, not a problem. */
  schedulePaused: boolean;
}

/** Runs a job through the audited route, and says how it ended. */
function useRunJob(onQueued: () => void) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return async (
    job: SystemJobRow,
    input: { reason: string; idempotencyKey: string; typed?: string },
  ) => {
    try {
      // A job with a word needs a fresh sign-in; this asks for it and sends the run again.
      const response = await fetchWithReauth("/api/admin/system-jobs/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jobId: job.id,
          reason: input.reason,
          idempotencyKey: input.idempotencyKey,
          ...(input.typed ? { confirm: input.typed } : {}),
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
      // A long job answers before it finishes; its state shows under the jobs we started by hand.
      if (result.dispatched) {
        if (result.requestId) onQueued();
        toast({
          title: `${job.title} ${result.accepted ? "is in line" : "started"}`,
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
      void queryClient.invalidateQueries({ queryKey: [...JOB_RUNS_QUERY_KEY] });
      // The lists are read on the server; this reads them again with the new run.
      router.refresh();
    }
  };
}

const ALL = "all";
const FILTER_KEYS = ["about"] as const;
const aboutParam = z.enum(JOB_CATEGORIES).nullable().catch(null);
const ABOUT_OPTIONS = [
  { value: ALL, label: "Everything" },
  ...JOB_CATEGORIES.map((category) => ({
    value: category,
    label: JOB_CATEGORY_LABEL[category],
  })),
];

const matches = (line: JobLine, search: string, about: string | null) =>
  (about === null || line.job?.category === about) &&
  (search === "" ||
    [line.name, line.jobName, line.job?.operatorDescription ?? ""].some(
      (text) => text.toLowerCase().includes(search),
    ));

/** Every job, with a search and what it is about. */
function AllJobs({
  lines,
  onOpen,
}: Readonly<{ lines: JobLine[]; onOpen: (line: JobLine) => void }>) {
  const { q, setQ, filters, setFilter, clear } = useListParams({
    filterKeys: FILTER_KEYS,
  });
  const about = aboutParam.parse(filters.about ?? null);
  const search = q.trim().toLowerCase();
  const shown = lines.filter((line) => matches(line, search, about));
  return (
    <ListPanel
      filters={
        <FilterBar
          search={{
            label: "Search jobs",
            placeholder: "What the job does",
            value: q,
            onChange: setQ,
          }}
          selects={[
            {
              key: "about",
              label: "About",
              value: about ?? ALL,
              options: ABOUT_OPTIONS,
              onChange: (value) =>
                setFilter("about", value === ALL ? null : value),
            },
          ]}
          canClear={Boolean(q) || about !== null}
          onClear={clear}
        />
      }
      loading={false}
      failed={false}
      onRetry={() => undefined}
      isEmpty={shown.length === 0}
      empty={<NoResults title="No job matches this" onClear={clear} />}
    >
      {shown.map((line) => (
        <JobRow
          key={line.key}
          line={line}
          problem={false}
          onOpen={() => onOpen(line)}
        />
      ))}
    </ListPanel>
  );
}

/**
 * System health's two job lists. A row opens the job's last runs, and from
 * there it can be run with a reason; a job that moves money also asks for a word.
 */
export function SystemJobsPanel({
  view,
  jobs,
  metrics,
  environment,
  schedulePaused,
}: Readonly<SystemJobsPanelProps>) {
  const [requestsKey, setRequestsKey] = useState(0);
  const [running, setRunning] = useState<SystemJobRow | null>(null);
  // One key per press of Run; a retry from the same dialog reuses it, so the server returns the same request.
  const [runKey, setRunKey] = useState("");
  const [viewing, setViewing] = useState<JobLine | null>(null);
  const [checking, setChecking] = useState<JobLine | null>(null);
  const runJob = useRunJob(() => setRequestsKey((key) => key + 1));

  const lines = useMemo(
    () => jobLines(jobs, metrics, schedulePaused),
    [jobs, metrics, schedulePaused],
  );
  const jobTitles = useMemo(
    () => Object.fromEntries(jobs.map((job) => [job.id, job.title])),
    [jobs],
  );
  const problems = problemLines(lines);
  const ledgerLine = lines.find((line) => line.check === "ledgers");

  return (
    <>
      <AdminRunRequests refreshKey={requestsKey} jobTitles={jobTitles} />
      {metrics === null && (
        <p role="alert" className="text-sm text-muted-foreground">
          We couldn’t read which jobs ran. You can still run one from All jobs.
        </p>
      )}
      {view === "problems" && metrics !== null && (
        <ListPanel
          title={problems.length > 0 ? "Not working" : undefined}
          loading={false}
          failed={false}
          onRetry={() => undefined}
          isEmpty={problems.length === 0}
          empty={
            <EmptyState
              title="Everything is running"
              description="A job shows here when it fails or is late."
            />
          }
        >
          {problems.map((line) => (
            <JobRow
              key={line.key}
              line={line}
              problem
              onOpen={() => setViewing(line)}
            />
          ))}
        </ListPanel>
      )}
      {view === "problems" && ledgerLine && (
        <MoneyCheckPanel line={ledgerLine} />
      )}
      {view === "all" && <AllJobs lines={lines} onOpen={setViewing} />}

      {viewing && (
        <JobRunsDrawer
          line={viewing}
          environment={environment}
          onClose={() => setViewing(null)}
          onRun={(job) => {
            // Random v4, not newId(): an idempotency key.
            setRunKey(crypto.randomUUID());
            setViewing(null);
            setRunning(job);
          }}
          onCheck={() => {
            setViewing(null);
            setChecking(viewing);
          }}
        />
      )}
      {running && (
        <RunJobDialog
          job={running}
          onRun={(reason, typed) =>
            runJob(running, { reason, idempotencyKey: runKey, typed })
          }
          onClose={() => setRunning(null)}
        />
      )}
      {checking && (
        <CheckDialog
          line={checking}
          label="Run one part"
          onClose={() => setChecking(null)}
        />
      )}
    </>
  );
}
