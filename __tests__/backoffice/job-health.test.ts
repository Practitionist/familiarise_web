/**
 * @vitest-environment node
 */

/**
 * How System health words a job, and which jobs the Problems tab lists: a job
 * failing since its last finished run, or one past its freshness budget.
 */

import { describe, expect, it } from "vitest";
import {
  humaniseJobName,
  isProblem,
  jobHealth,
  jobLines,
  problemLines,
} from "@/lib/backoffice/job-health";
import type {
  JobRunMetric,
  JobRunMetrics,
} from "@/lib/backoffice/job-run-metrics";
import type { SystemJobRow } from "@/lib/cron/job-categories";

const metric = (
  over: Partial<JobRunMetric> & { jobName: string },
): JobRunMetric => ({
  runs: 0,
  succeeded: 0,
  attention: 0,
  partial: 0,
  failed: 0,
  held: 0,
  skipped: 0,
  idleSkips: 0,
  running: 0,
  p50Ms: null,
  p95Ms: null,
  itemsProcessed: 0,
  lastSuccessAt: null,
  lastRun: null,
  consecutiveFailures: 0,
  lastError: null,
  missed: { state: "ok", basis: "slo" },
  daily: [],
  ...over,
});

const job = (id: string, jobName = id): SystemJobRow => ({
  id,
  jobName,
  category: "Payments",
  title: `Title of ${id}`,
  operatorDescription: null,
  schedule: "Every 15 minutes",
  scheduleUtc: "Every 15 minutes",
  confirmPhrase: null,
  runBlocked: null,
});

const metricsOf = (jobs: JobRunMetric[]): JobRunMetrics => ({
  days: [],
  environment: "production",
  jobs,
});

/** The schedule runs unless a case says it is paused. */
const healthOf = (m: JobRunMetric | undefined, paused = false) =>
  jobHealth(m, paused);
const linesOf = (
  jobs: SystemJobRow[],
  metrics: JobRunMetrics | null,
  paused = false,
) => jobLines(jobs, metrics, paused);

describe("jobHealth", () => {
  it("puts a failure streak ahead of every other state", () => {
    expect(
      healthOf(
        metric({
          jobName: "a",
          consecutiveFailures: 1,
          missed: { state: "missed", basis: "slo" },
        }),
      ),
    ).toBe("failing");
  });

  it("calls a job past its freshness budget overdue, and one inside it healthy", () => {
    expect(
      healthOf(
        metric({ jobName: "a", missed: { state: "missed", basis: "slo" } }),
      ),
    ).toBe("overdue");
    expect(healthOf(metric({ jobName: "a" }))).toBe("healthy");
  });

  it("flags a finished run with findings without calling it a problem", () => {
    const health = healthOf(
      metric({
        jobName: "a",
        lastRun: {
          at: "2026-12-09T00:00:00.000Z",
          status: "COMPLETED",
          outcome: "ATTENTION",
        },
      }),
    );
    expect(health).toBe("attention");
    expect(isProblem(health)).toBe(false);
  });

  it("reads a job with no run rows, or none in this environment, as neither healthy nor a problem", () => {
    expect(healthOf(undefined)).toBe("unscheduled");
    expect(
      healthOf(
        metric({ jobName: "a", missed: { state: "no-runs", basis: null } }),
      ),
    ).toBe("no-runs");
    expect(isProblem("unscheduled")).toBe(false);
    expect(isProblem("no-runs")).toBe(false);
  });
});

describe("jobLines", () => {
  const jobs = [
    job("reconcile-refunds", "reconcile-pending-refunds"),
    job("ops-digest"),
  ];

  it("joins each registry job to its figures by the name its run rows carry", () => {
    const lines = linesOf(
      jobs,
      metricsOf([
        metric({
          jobName: "reconcile-pending-refunds",
          consecutiveFailures: 2,
        }),
      ]),
    );
    expect(lines.map((l) => [l.key, l.health, l.check])).toEqual([
      // The money check that runs one batch of the job rides on its row.
      ["reconcile-refunds", "failing", "refunds"],
      ["ops-digest", "unscheduled", null],
    ]);
  });

  it("lists a run name no registry job claims after the registry, by a humanised name and with nothing to run", () => {
    const lines = linesOf(
      jobs,
      metricsOf([metric({ jobName: "retired-sweep" })]),
    );
    expect(lines.at(-1)).toMatchObject({
      key: "retired-sweep",
      name: "Retired sweep",
      job: null,
    });
    expect(humaniseJobName("stream_sync-users")).toBe("Stream sync users");
  });

  it("leaves health unknown when the run history could not be read", () => {
    const lines = linesOf(jobs, null);
    expect(lines.map((l) => l.health)).toEqual([null, null]);
    expect(problemLines(lines)).toEqual([]);
  });
});

it("lists only failing and overdue jobs as problems, most failures first", () => {
  const jobs = [job("a"), job("b"), job("c"), job("d")];
  const lines = linesOf(
    jobs,
    metricsOf([
      metric({ jobName: "a" }),
      metric({ jobName: "b", missed: { state: "missed", basis: "slo" } }),
      metric({ jobName: "c", consecutiveFailures: 1 }),
      metric({ jobName: "d", consecutiveFailures: 4 }),
    ]),
  );
  expect(problemLines(lines).map((l) => l.key)).toEqual(["d", "c", "b"]);
});

describe("while scheduled jobs are paused or held", () => {
  const overdue = metric({
    jobName: "b",
    missed: { state: "missed", basis: "slo" },
  });

  it("reads a job past its budget as paused, which is not a problem", () => {
    expect(healthOf(overdue, true)).toBe("paused");
    expect(isProblem("paused")).toBe(false);
    // The same job is overdue, and a problem, once the schedule runs.
    expect(healthOf(overdue, false)).toBe("overdue");
    expect(isProblem("overdue")).toBe(true);
  });

  it("still reads a failing job as failing, and a job inside its budget as healthy", () => {
    expect(
      healthOf(metric({ jobName: "c", consecutiveFailures: 1 }), true),
    ).toBe("failing");
    expect(
      healthOf(
        metric({
          jobName: "c",
          consecutiveFailures: 2,
          missed: { state: "missed", basis: "slo" },
        }),
        true,
      ),
    ).toBe("failing");
    expect(healthOf(metric({ jobName: "a" }), true)).toBe("healthy");
  });

  it("lists no problem when every job is only overdue, and exactly the failing job when one fails", () => {
    const jobs = [job("a"), job("b"), job("c")];
    const allOverdue = metricsOf(
      jobs.map((j) =>
        metric({ jobName: j.id, missed: { state: "missed", basis: "slo" } }),
      ),
    );
    expect(problemLines(linesOf(jobs, allOverdue, true))).toEqual([]);
    expect(
      problemLines(linesOf(jobs, allOverdue, false)).map((l) => l.key),
    ).toEqual(["a", "b", "c"]);

    const oneFailing = metricsOf(
      allOverdue.jobs.map((m) =>
        m.jobName === "b" ? { ...m, consecutiveFailures: 3 } : m,
      ),
    );
    expect(
      problemLines(linesOf(jobs, oneFailing, true)).map((l) => l.key),
    ).toEqual(["b"]);
  });
});
