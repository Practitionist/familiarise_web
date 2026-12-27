/**
 * @vitest-environment node
 */

/**
 * A System health row reads its run figures under the name its run rows
 * carry. A ticker job whose runs are recorded under another name than its
 * registry slug still finds them, so it shows its real state and is listed
 * once.
 */

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { jobLines } from "@/lib/backoffice/job-health";
import { buildJobRunMetrics } from "@/lib/backoffice/job-run-metrics";
import { getCleanupJobHandlers } from "@/lib/cron/cleanup-registry";
import { systemJobRows } from "@/lib/cron/job-catalog";
import { JOB_SCHEDULES, jobNameFor } from "@/lib/cron/schedule";

const now = new Date("2026-12-12T12:00:00Z");
const REMINDERS = "appointment-reminders";
const REMINDER_RUNS = "send-appointment-reminders";

/** Every ticker target whose run rows carry another name than the target. */
const renamed = JOB_SCHEDULES.map((schedule) => schedule.name).filter(
  (target) => jobNameFor(target) !== target,
);

const rowOf = (id: string) => {
  const row = systemJobRows(now).find((job) => job.id === id);
  if (!row) throw new Error(`no job ${id}`);
  return row;
};

/** Production figures in which the reminders last finished `minutesAgo`, under the name their run rows carry. */
function linesWithReminderRun(minutesAgo: number) {
  const metrics = buildJobRunMetrics({
    now,
    environment: "production",
    counts: [
      {
        jobName: REMINDER_RUNS,
        status: "COMPLETED",
        outcome: "COMPLETED",
        count: 4,
        itemsProcessed: 12,
      },
    ],
    percentiles: [],
    daily: [],
    lastSuccess: [
      {
        jobName: REMINDER_RUNS,
        endedAt: new Date(now.getTime() - minutesAgo * 60_000),
      },
    ],
  });
  return jobLines(systemJobRows(now), metrics, false);
}

it("reads appointment reminders under the name their runs are recorded under", () => {
  expect(jobNameFor(REMINDERS)).toBe(REMINDER_RUNS);
  expect(rowOf(REMINDERS).jobName).toBe(REMINDER_RUNS);
});

it("shows appointment reminders' real state, not Not scheduled, and lists them once", () => {
  const fresh = linesWithReminderRun(5);
  const line = fresh.find((l) => l.job?.id === REMINDERS);
  expect(line?.health).toBe("healthy");
  expect(line?.metric?.runs).toBe(4);
  // The runs drawer reads the same name, and Run now still sends the registry slug.
  expect(line?.jobName).toBe(REMINDER_RUNS);
  expect(line?.key).toBe(REMINDERS);
  // The same run rows no longer appear as a second, unnamed row.
  expect(fresh.filter((l) => l.jobName === REMINDER_RUNS)).toHaveLength(1);

  const stale = linesWithReminderRun(24 * 60).find(
    (l) => l.job?.id === REMINDERS,
  );
  expect(stale?.health).toBe("overdue");
});

it("leaves every other renamed job reading the name it already read", () => {
  const others = renamed.filter((target) => target !== REMINDERS);
  expect(others).toHaveLength(8);
  for (const target of others) {
    expect({ target, jobName: rowOf(target).jobName }).toEqual({
      target,
      jobName: getCleanupJobHandlers(target)?.job,
    });
    expect(rowOf(target).jobName).toBe(jobNameFor(target));
  }
});

it("leaves a job with no other run name on the name its handlers run under", () => {
  const renamedIds = new Set<string>(renamed);
  for (const row of systemJobRows(now)) {
    if (renamedIds.has(row.id)) continue;
    expect({ id: row.id, jobName: row.jobName }).toEqual({
      id: row.id,
      jobName: getCleanupJobHandlers(row.id)?.job ?? row.id,
    });
  }
});
