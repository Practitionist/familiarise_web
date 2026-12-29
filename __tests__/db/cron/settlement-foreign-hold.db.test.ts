/**
 * A settlement with a line not in INR stays held although the run that found it failed,
 * on real Postgres with the real job lease: the hold is recorded before any of its INR
 * lines is stored, so no later run can post it from those lines alone.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";

/** Report rows by IST day (`YYYY-M-D`), and settlement entity amounts by id. */
const report = vi.hoisted(() => new Map<string, unknown[]>());
const settlements = vi.hoisted(() => new Map<string, number>());
const run = vi.hoisted(() => ({ fails: false, saved: "" }));
vi.mock("../../../lib/payments/core/razorpay", () => ({
  getRazorpayClient: () => ({
    settlements: {
      reports: async (q: { year: number; month: number; day: number }) => ({
        items: report.get(`${q.year}-${q.month}-${q.day}`) ?? [],
      }),
      fetch: async (id: string) => {
        const amount = settlements.get(id);
        if (amount === undefined) throw new Error("unknown settlement");
        return { id, entity: "settlement", amount };
      },
    },
  }),
  withRazorpaySdkTimeout: (_op: string, fn: () => Promise<unknown>) => fn(),
}));
// The run reports inside its lease, once its lines are stored: a report that throws fails it there.
vi.mock("../../../lib/observability/standing-finding", () => ({
  reportStandingFinding: async () => {
    if (run.fails) {
      run.saved = await savedByTheRunningJob();
      throw new Error("the run died");
    }
  },
}));

import { runReconcileGatewaySettlements } from "../../../jobs/reconcile/reconcile-gateway-settlements";
import {
  CronLeaseLostError,
  CronLockHeldError,
  readJobCheckpoint,
  withCronLock,
} from "../../../lib/cron/with-cron-lock";

const JOB = "reconcile-gateway-settlements";
const DAY = "2026-10-05";
/** 2026-10-20 08:00 IST, two weeks after the day read by hand. */
const NOW = new Date("2026-10-20T02:30:00Z");
const settledAt = Math.floor(Date.parse(`${DAY}T10:00:00+05:30`) / 1000);

const line = (settlementId: string, amount: number, currency?: string) => ({
  entity_id: `trf_dbtier_${randomUUID()}`,
  type: "transfer",
  amount,
  credit: amount,
  debit: 0,
  settlement_id: settlementId,
  settled_at: settledAt,
  ...(currency ? { currency } : {}),
});

/** What the job's RUNNING row holds, before any finish is written. */
async function savedByTheRunningJob(): Promise<string> {
  const row = await prisma.systemJobExecution.findFirstOrThrow({
    where: { jobName: JOB, status: "RUNNING" },
    select: { result: true },
  });
  return JSON.stringify(row.result);
}

const isPosted = async (settlementId: string) =>
  (await prisma.ledgerTransaction.count({
    where: { idempotencyKey: `settlement:${settlementId}` },
  })) === 1;

beforeEach(async () => {
  report.clear();
  settlements.clear();
  run.fails = false;
  await prisma.systemJobExecution.deleteMany({ where: { jobName: JOB } });
});

/** A ₹500 INR line beside a USD one, whose settlement entity names only the ₹500. */
function mixedSettlement() {
  const id = `setl_dbtier_${randomUUID()}`;
  report.set("2026-10-5", [line(id, 50_000), line(id, 900, "USD")]);
  settlements.set(id, 50_000);
  return id;
}

const byHand = () =>
  runReconcileGatewaySettlements(Date.now(), NOW, { date: DAY });
const scheduled = () => runReconcileGatewaySettlements(Date.now(), NOW);

it("a manual run that fails after storing its INR lines still holds the settlement", async () => {
  const id = mixedSettlement();
  run.fails = true;
  await expect(byHand()).rejects.toThrow("the run died");
  expect(
    await prisma.gatewaySettlementLine.count({ where: { settlementId: id } }),
  ).toBe(1);

  run.fails = false;
  report.clear();
  const next = await scheduled();

  expect(await isPosted(id)).toBe(false);
  expect(JSON.parse(next.checkpoint ?? "{}").settle.foreign).toEqual([id]);
});

it("a run killed before it could finish leaves the hold to the run that takes its lease", async () => {
  const id = mixedSettlement();
  run.fails = true;
  await byHand().catch(() => undefined);
  expect(run.saved).toContain(id);
  // The process is gone: its row stays RUNNING with the lease run out, holding only what it held before any finish.
  await prisma.$executeRaw`
    UPDATE "SystemJobExecution"
    SET "status" = 'RUNNING', "endedAt" = NULL, "outcome" = NULL, "startedAt" = now() - interval '1 hour',
        "result" = ${run.saved}::jsonb
    WHERE "jobName" = ${JOB}`;

  run.fails = false;
  report.clear();
  await scheduled();

  expect(await isPosted(id)).toBe(false);
});

it("keeps the walk's own position when a manual run saves only a hold", async () => {
  await scheduled();
  const before = JSON.parse((await readJobCheckpoint(JOB)) ?? "{}");
  const id = mixedSettlement();
  run.fails = true;
  await expect(byHand()).rejects.toThrow("the run died");

  const after = JSON.parse((await readJobCheckpoint(JOB)) ?? "{}");
  expect(after).toEqual({
    ...before,
    settle: { ...before.settle, foreign: [id] },
  });
});

it("a run whose lease has run out saves nothing, so a run taking over never copies an older checkpoint", async () => {
  const late = withCronLock(JOB, { failMode: "closed" }, async (lease) => {
    await lease.saveCheckpoint("first");
    await prisma.$executeRaw`
      UPDATE "SystemJobExecution" SET "startedAt" = now() - interval '1 hour'
      WHERE "jobName" = ${JOB} AND "status" = 'RUNNING'`;
    await lease.saveCheckpoint("too late");
  });
  await expect(late).rejects.toBeInstanceOf(CronLeaseLostError);
  const row = await prisma.systemJobExecution.findFirstOrThrow({
    where: { jobName: JOB },
    select: { result: true },
  });
  expect(JSON.stringify(row.result)).not.toContain("too late");
});

it("a checkpoint saved while another run takes the lease over is not lost: the run after it reads it", async () => {
  const { id } = await prisma.systemJobExecution.create({
    data: {
      jobId: JOB,
      jobName: JOB,
      status: "RUNNING",
      trigger: "CRON",
      startedAt: new Date(Date.now() - 60 * 60_000),
      result: { checkpoint: "older" },
    },
    select: { id: true },
  });
  const take = () =>
    withCronLock(JOB, { failMode: "closed" }, () => readJobCheckpoint(JOB));
  let taking: Promise<unknown> = Promise.resolve();
  await prisma.$transaction(async (tx) => {
    await tx.systemJobExecution.update({
      where: { id },
      data: { result: { checkpoint: "newer" } },
    });
    // It has read "older" and waits for this row.
    taking = take().catch((error: unknown) => error);
    await expect
      .poll(
        async () =>
          (
            await prisma.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%SystemJobExecution%'`
          )[0].waiting,
        { timeout: 4_000 },
      )
      .toBe(1);
  });

  expect(await taking).toBeInstanceOf(CronLockHeldError);
  expect(await take()).toBe("newer");
});
