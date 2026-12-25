/**
 * Drill (f): an active-host switch while both hosts are live. Two hosts share
 * one database, so the job lease and the tick claim, not the fleet switch,
 * keep a job from running twice. Real Postgres, disposable CI database only.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { CronLockHeldError, withCronLock } from "../../lib/cron/with-cron-lock";
import { POST as claimTickSlot } from "../../app/api/health/jobs/tick/route";
import { readIdleCompletions } from "../../lib/cron/idle-skips";
import { jobNameFor, TARGETS, TICK_CLAIM_JOB } from "../../lib/cron/schedule";

const LEASE = { failMode: "closed" as const, ttlMs: 90_000 };

it("drill (f): the second host cannot take a lease the first host holds", async () => {
  const jobName = `fleet-drill-held-${randomUUID()}`;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const running = new Promise<void>((resolve) => (entered = resolve));

  const firstHost = withCronLock(jobName, LEASE, async () => {
    entered();
    await held;
    return { success: true };
  });
  await running;

  const secondHostRan = vi.fn(async function () {
    return { success: true };
  });
  await expect(
    withCronLock(jobName, LEASE, secondHostRan),
  ).rejects.toBeInstanceOf(CronLockHeldError);
  expect(secondHostRan).not.toHaveBeenCalled();

  release();
  await firstHost;
  const rows = await prisma.systemJobExecution.findMany({
    where: { jobName },
    select: { status: true },
  });
  expect(rows).toEqual([{ status: "COMPLETED" }]);
});

it("drill (f): two hosts racing for a free lease run the job once", async () => {
  const jobName = `fleet-drill-race-${randomUUID()}`;
  const ran = vi.fn();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  // Bounded: if both hosts were admitted, neither would settle on its own.
  const failSafe = setTimeout(release, 10_000);
  const host = () =>
    withCronLock(jobName, LEASE, async () => {
      ran();
      await gate;
      return { success: true };
    });

  const hosts = [host(), host()];
  try {
    // The refused host settles while the admitted one still holds the lease.
    await Promise.race(hosts.map((p) => p.catch(() => undefined)));
  } finally {
    release();
    clearTimeout(failSafe);
  }
  const outcomes = await Promise.allSettled(hosts);

  expect(ran).toHaveBeenCalledTimes(1);
  expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
  const refused = outcomes.find((o) => o.status === "rejected");
  expect(refused?.status === "rejected" && refused.reason).toBeInstanceOf(
    CronLockHeldError,
  );
});

it("drill (f): both hosts dispatching one five-minute slot, the tick claim admits one", async () => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "fleet-drill-secret";
  try {
    const tickId = randomUUID();
    const slot = new Date(
      Math.floor(Date.now() / 300_000) * 300_000,
    ).toISOString();
    const claim = () =>
      claimTickSlot(
        new NextRequest(
          `http://localhost/api/health/jobs/tick?tickId=${tickId}&slot=${encodeURIComponent(slot)}&attempt=${randomUUID()}&due=`,
          {
            method: "POST",
            headers: { authorization: "Bearer fleet-drill-secret" },
          },
        ),
      );

    const answers = await Promise.all([claim(), claim()]);
    const claims = await Promise.all(
      answers.map(async (res) => (await res.json()).claim),
    );

    expect(answers.map((res) => res.status)).toEqual([200, 200]);
    expect(claims.sort()).toEqual(["duplicate", "owned"]);
    await expect(
      prisma.systemJobExecution.count({ where: { id: tickId } }),
    ).resolves.toBe(1);
  } finally {
    process.env.CRON_SECRET = previousSecret;
  }
});

it("an idle skip counts only from a tick row whose finish was recorded: a legacy claim row without one advances nothing", async () => {
  // Unique per run and within the column's 32 characters.
  const environment = `fleet-${randomUUID().slice(0, 8)}`;
  const [legacy, confirmed] = TARGETS;
  const at = new Date();
  const tickRow = (
    idle: string[],
    dispatch?: { claim: string; finishedAt: string },
  ) => ({
    id: randomUUID(),
    jobId: TICK_CLAIM_JOB,
    jobName: TICK_CLAIM_JOB,
    status: "COMPLETED" as const,
    startedAt: at,
    endedAt: at,
    durationMs: dispatch ? 1_200 : 0,
    trigger: "CRON" as const,
    environment,
    outcome: "COMPLETED" as const,
    result: {
      reason: "tick-claim",
      idle,
      idleCount: idle.length,
      ...(dispatch ? { dispatch } : {}),
    },
  });
  // The older writer stored its skips with the claim, before the ticker had the reply.
  await prisma.systemJobExecution.createMany({
    data: [
      tickRow([legacy]),
      tickRow([confirmed], { claim: "owned", finishedAt: at.toISOString() }),
    ],
  });

  const credited = await readIdleCompletions(
    prisma,
    environment,
    new Date(at.getTime() - 60_000),
  );

  expect(credited).toEqual([
    { jobName: jobNameFor(confirmed), endedAt: at, skips: 1 },
  ]);
});
