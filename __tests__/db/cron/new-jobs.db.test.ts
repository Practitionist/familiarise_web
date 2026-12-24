/**
 * When production first knew of a job, read from the target lists its ticks
 * wrote. Each case runs in one rolled-back transaction under its own environment.
 */
import { describe, expect, it } from "vitest";

import { newId } from "../../../lib/ids/new-id";
import { readNewJobs, TARGETS_RESULT_KEY } from "../../../lib/cron/new-jobs";
import { OPERATIONAL_COMPLETION_REQUIREMENTS } from "../../../lib/cron/operational-health";
import { TICK_CLAIM_JOB } from "../../../lib/cron/schedule";
import { inRolledBackTransaction } from "../rollback-harness";

const NOW = new Date();
const JOB = OPERATIONAL_COMPLETION_REQUIREMENTS[0];
const HOUR_MS = 60 * 60_000;

/** The new-job verdict when ticks at these ages listed these targets. */
async function verdict(
  ticks: { hoursAgo: number; targets?: string[] }[],
  ran?: "COMPLETED" | "FAILED" | "RUNNING" | "CANCELLED",
) {
  return inRolledBackTransaction(async (tx) => {
    const environment = `t-${newId().slice(-12)}`;
    const row = (
      jobName: string,
      hoursAgo: number,
      result: object,
      status: NonNullable<typeof ran> = "COMPLETED",
    ) => {
      const at = new Date(NOW.getTime() - hoursAgo * HOUR_MS);
      return {
        id: newId(),
        jobId: jobName,
        jobName,
        status,
        startedAt: at,
        endedAt: at,
        durationMs: 1,
        trigger: "CRON" as const,
        environment,
        result,
      };
    };
    await tx.systemJobExecution.createMany({
      data: [
        ...ticks.map(({ hoursAgo, targets }) =>
          row(TICK_CLAIM_JOB, hoursAgo, {
            appRelease: process.env.BUILD_SHA ?? null,
            ...(targets ? { [TARGETS_RESULT_KEY]: targets } : {}),
          }),
        ),
        ...(ran ? [row(JOB.jobName, 1_000, {}, ran)] : []),
      ],
    });
    return readNewJobs(tx, environment, [JOB], NOW);
  });
}

describe("readNewJobs", () => {
  const budgetHours = JOB.maxAgeMinutes / 60;

  it("counts from the earliest tick that listed the job, not the latest release", async () => {
    const listed = { targets: [JOB.target, "another-job"] };
    const recent = { hoursAgo: budgetHours / 2, ...listed };
    expect([...(await verdict([recent, { hoursAgo: 0 }]))]).toEqual([
      JOB.jobName,
    ]);
    expect(
      (await verdict([recent, { hoursAgo: budgetHours + 1, ...listed }])).size,
    ).toBe(0);
  });

  it("holds nothing back for a job no tick listed, or one with a finished run", async () => {
    expect(
      (await verdict([{ hoursAgo: 0, targets: ["another-job"] }])).size,
    ).toBe(0);
    const listed = [{ hoursAgo: 0, targets: [JOB.target] }];
    expect((await verdict(listed, "COMPLETED")).size).toBe(0);
    expect((await verdict(listed, "FAILED")).size).toBe(0);
    expect((await verdict(listed, "CANCELLED")).size).toBe(0);
  });

  it("keeps a new job new while its first run is going", async () => {
    const listed = [{ hoursAgo: 0, targets: [JOB.target] }];
    expect((await verdict(listed, "RUNNING")).size).toBe(1);
  });
});
