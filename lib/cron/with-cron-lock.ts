import * as Sentry from "@sentry/core";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  CronLeaseLostError,
  CronLockHeldError,
  CronLockUnavailableError,
} from "@/lib/cron/cron-lock-errors";
import { isPoolExhaustion, isUniqueViolation } from "@/lib/db/pg-errors";
import type { PrismaLike } from "@/lib/prisma";
import { jobOutcome } from "@/lib/cron/job-outcome";
import {
  currentRun,
  noteCounter,
  noteRunFinished,
  noteRunId,
  schedulerTrigger,
} from "@/lib/cron/run-context";
import {
  checkpointOf,
  jobEnvironment,
  runOutcomeOfJob,
  statusOfOutcome,
  type RunOutcome,
} from "@/lib/cron/run-outcome";
import { mayWriteProductionState } from "@/lib/production-state";
import { newId } from "@/lib/ids/new-id";

// Postgres leases prevent overlap; each worker must independently tolerate replay.

export { CronLeaseLostError, CronLockHeldError, CronLockUnavailableError };

const DEFAULT_TTL_MS = 15 * 60 * 1000; // workflows set timeout-minutes: 10
/** Payout/reconcile family runs up to 30 min — lock must outlive it. */
export const LONG_JOB_TTL_MS = 35 * 60 * 1000;

export interface CronLockOpts {
  ttlMs?: number;
  /**
   * closed — money jobs: without a real lock the job refuses to run and the
   *   workflow's notify-on-failure step pages (silent unlocked double-runs of
   *   dunning/payout sweeps are worse than a missed schedule).
   * open — cleanup/alert jobs: run unlocked with a warning when the lock table
   *   is unavailable; their side effects are harmless to repeat.
   */
  failMode: "open" | "closed";
}

/** #697 — errorLog is @db.Text but a stack dump has no business being unbounded. */
const ERROR_LOG_MAX_CHARS = 8_000;

const LEASE_EXPIRED_SWEEP_MESSAGE = "Lease expired (stale RUNNING row swept)";

/** The fields a taker's sweep writes on the row it took over. */
const sweptResultSchema = z.object({
  reason: z.string().optional(),
  takenOverBy: z.string().optional(),
  checkpoint: z.string().nullable().optional(),
  tickId: z.string().optional(),
});

/** The tick that sent a run, as its row has held it since the start; empty for a run no tick sent. */
const tickOf = (result: unknown): { tickId?: string } => {
  const tickId = sweptResultSchema.safeParse(result).data?.tickId;
  return tickId ? { tickId } : {};
};

/** Handed to a locked job; `signal` aborts once this run no longer owns its lease. */
export interface CronLease {
  readonly signal: AbortSignal;
  /** Records a checkpoint now, so it outlives a run that fails, dies or is taken over; the run's own result replaces it. */
  readonly saveCheckpoint: (checkpoint: string) => Promise<void>;
}

/** A fail-open run holds no lease, so nothing can take it over. */
const UNLOCKED_LEASE: CronLease = {
  signal: new AbortController().signal,
  saveCheckpoint: async () => undefined,
};

/** `/api/health` reads it as production's dead-man signal. */
const HEARTBEAT_KEY = "cron:heartbeat:last";

type SystemJobExecutionDelegate = Awaited<
  ReturnType<typeof getExecutionDelegate>
>;

const PRISMA_CONNECTION_ERROR_CODES = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
]);

export function isDbConnectionOrPoolError(error: unknown): boolean {
  if (isPoolExhaustion(error)) return true;
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && PRISMA_CONNECTION_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = (error as { message?: unknown }).message;
  return (
    typeof msg === "string" &&
    /connection|pool|timeout|unreachable|ECONNREFUSED|ECONNRESET|terminating connection/i.test(
      msg,
    )
  );
}

/** The same fault, raised by Prisma itself, so a vendor timeout in a mixed path is not mistaken for one. */
export function isPrismaConnectionOrPoolError(error: unknown): boolean {
  if (!isDbConnectionOrPoolError(error) || typeof error !== "object") {
    return false;
  }
  const { code, name } = error as { code?: unknown; name?: unknown };
  if (typeof code === "string" && PRISMA_CONNECTION_ERROR_CODES.has(code)) {
    return true;
  }
  return (
    typeof name === "string" &&
    (name.startsWith("PrismaClient") || name === "DriverAdapterError")
  );
}

async function getExecutionDelegate() {
  const { default: prisma } = await import("@/lib/prisma");
  return prisma.systemJobExecution;
}

async function touchRedisHeartbeat(): Promise<void> {
  if (!mayWriteProductionState(HEARTBEAT_KEY)) return;
  try {
    const { default: redis } = await import("@/lib/redis");
    await redis.set(HEARTBEAT_KEY, new Date().toISOString());
  } catch {
    // Execution history remains authoritative when Redis is unavailable.
  }
}

/**
 * The checkpoint the job's latest finished run that recorded one left, or null to start from the beginning.
 * Runs that wrote no checkpoint key are skipped however many there are; a JSON null is the wrap marker.
 */
export async function readJobCheckpoint(
  jobName: string,
  db?: Pick<PrismaLike, "$queryRaw">,
): Promise<string | null> {
  // A caller inside a transaction reads through it; the pool may hold one connection.
  const prisma = db ?? (await import("@/lib/prisma")).default;
  // Prisma's JSON filters cannot test for a key, and a missing key differs from a JSON null only in SQL.
  const rows = await prisma.$queryRaw<{ result: unknown }[]>`
    SELECT "result" FROM "SystemJobExecution"
    WHERE "jobName" = ${jobName}
      AND "status" IN ('COMPLETED', 'FAILED')
      AND jsonb_exists("result", 'checkpoint')
    ORDER BY "startedAt" DESC
    LIMIT 1`;
  return checkpointOf(rows[0]?.result)?.checkpoint ?? null;
}

async function recordJobFinish(
  jobName: string,
  delegate: SystemJobExecutionDelegate,
  executionId: string,
  acquiredAtMs: number,
  outcome: RunOutcome,
  error?: unknown,
  checkpoint?: { checkpoint: string | null } | null,
): Promise<"landed" | "lost" | "unwritten"> {
  try {
    const now = new Date();
    const finished = await delegate.updateMany({
      where: { id: executionId, status: "RUNNING" },
      data: {
        status: statusOfOutcome(outcome),
        outcome,
        result: { ...(checkpoint ?? {}), ...tickOf(currentRun()) },
        endedAt: now,
        durationMs: Math.max(0, now.getTime() - acquiredAtMs),
        errorLog:
          error === undefined
            ? undefined
            : String(
                error instanceof Error ? (error.stack ?? error.message) : error,
              ).slice(0, ERROR_LOG_MAX_CHARS),
      },
    });
    if (finished.count === 0) return "lost";
    noteRunFinished(executionId, checkpoint ?? null);
    if (outcome === "COMPLETED") await touchRedisHeartbeat();
    return "landed";
  } catch (err) {
    console.warn(`[${jobName}] job-trail finish write failed:`, err);
    return "unwritten";
  }
}

/** Tags every Sentry event of this request with the run id; telemetry never breaks a run. */
function tagSentryRun(executionId: string): void {
  try {
    Sentry.getIsolationScope().setTag("job_run_id", executionId);
  } catch {
    // Sentry may be uninitialised in CLI runs.
  }
}

// One cap on every host: a taker judges a run stale by its own lease, so hosts sharing
// the database must use the same length. Renewal every ttl/3 keeps a live run owned.
const MAX_LEASE_MS = 90_000;

export function effectiveLeaseTtlMs(ttlMs: number): number {
  return Math.min(ttlMs, MAX_LEASE_MS);
}

/** Notes on the swept row that its owner saw the takeover and stopped; status stays the taker's FAILED. */
async function recordLeaseLoss(
  jobName: string,
  delegate: SystemJobExecutionDelegate,
  executionId: string,
): Promise<void> {
  try {
    const row = await delegate.findUnique({
      where: { id: executionId },
      select: { status: true, result: true },
    });
    if (row?.status !== "FAILED") return;
    const swept = sweptResultSchema.safeParse(row.result);
    await delegate.updateMany({
      where: { id: executionId, status: "FAILED" },
      data: {
        result: {
          ...(swept.success ? swept.data : {}),
          aborted: "lease-lost",
        },
      },
    });
  } catch (err) {
    console.warn(`[${jobName}] lease-loss note failed:`, err);
  }
}

export async function withCronLock<T>(
  jobName: string,
  opts: CronLockOpts,
  fn: (lease: CronLease) => Promise<T>,
): Promise<T> {
  const ttlMs = effectiveLeaseTtlMs(opts.ttlMs ?? DEFAULT_TTL_MS);
  const sentBy = tickOf(currentRun());
  let delegate: SystemJobExecutionDelegate;

  let executionId: string;
  try {
    delegate = await getExecutionDelegate();
    const now = new Date();
    const cutoff = new Date(now.getTime() - ttlMs);
    const rowId = newId();

    // `startedAt` is the last heartbeat and `createdAt` the acquisition.
    // The partial unique index allows at most one RUNNING row per job.
    const running = await delegate.findFirst({
      where: { jobName, status: "RUNNING" },
      select: { id: true, startedAt: true, createdAt: true, result: true },
    });
    if (running && running.startedAt > cutoff) {
      throw new CronLockHeldError(jobName, running.id);
    }
    if (running) {
      // The swept row keeps its owner's environment column, not the taker's.
      const swept = await delegate.updateMany({
        where: {
          id: running.id,
          status: "RUNNING",
          startedAt: { lte: cutoff },
          // A checkpoint saved since the read fails the sweep; the job's next tick reads it.
          result: { equals: running.result ?? Prisma.DbNull },
        },
        data: {
          status: "FAILED",
          endedAt: now,
          durationMs: Math.max(0, now.getTime() - running.createdAt.getTime()),
          errorLog: LEASE_EXPIRED_SWEEP_MESSAGE,
          outcome: "FAILED",
          result: {
            ...checkpointOf(running.result),
            ...tickOf(running.result),
            reason: "lease-expired",
            takenOverBy: rowId,
          },
        },
      });
      if (swept.count > 0) noteCounter("leaseTakeover");
    }

    const row = await delegate.create({
      data: {
        id: rowId,
        jobId: jobName,
        jobName,
        status: "RUNNING",
        trigger: currentRun()?.trigger ?? schedulerTrigger(),
        triggeredByUserId: currentRun()?.triggeredByUserId,
        environment: jobEnvironment(),
        // Written at the start, so a run that dies still names the tick that sent it.
        ...(sentBy.tickId && { result: sentBy }),
      },
      select: { id: true },
    });
    if (row === null) {
      throw new CronLockHeldError(jobName);
    }
    executionId = row.id;
    noteRunId(row.id);
    tagSentryRun(row.id);
  } catch (err) {
    if (err instanceof CronLockHeldError) {
      throw err;
    }
    if (isUniqueViolation(err)) {
      throw new CronLockHeldError(jobName);
    }
    if (opts.failMode === "closed" || isDbConnectionOrPoolError(err)) {
      throw new CronLockUnavailableError(jobName);
    }
    console.warn(
      `[${jobName}] Postgres cron lock unavailable — running UNLOCKED (fail-open):`,
      err,
    );
    return fn(UNLOCKED_LEASE);
  }

  // Renewals advance `startedAt`, so duration is measured from this acquisition instant.
  const acquiredAtMs = Date.now();
  const renewal = startLeaseRenewal(jobName, delegate, executionId, ttlMs);

  // Every way this run learns it lost the lease ends here: the signal aborts, the
  // swept row keeps the taker's verdict and gains the marker, and the caller gets the error.
  const leaseLost = async (): Promise<CronLeaseLostError> => {
    renewal.stop();
    const lost = renewal.lose();
    await recordLeaseLoss(jobName, delegate, executionId);
    return lost;
  };

  const saved: { current: { checkpoint: string } | null } = { current: null };
  const saveCheckpoint = async (checkpoint: string): Promise<void> => {
    // Never on a lease that has run out: a run taking over may already have copied the last checkpoint.
    const kept = await delegate.updateMany({
      where: {
        id: executionId,
        status: "RUNNING",
        startedAt: { gt: new Date(Date.now() - ttlMs) },
      },
      data: { result: { checkpoint, ...sentBy } },
    });
    if (kept.count === 0) throw await leaseLost();
    saved.current = { checkpoint };
  };

  let result: T;
  try {
    result = await fn({ signal: renewal.signal, saveCheckpoint });
  } catch (err) {
    renewal.stop();
    if (renewal.signal.aborted) throw await leaseLost();
    const finish = await recordJobFinish(
      jobName,
      delegate,
      executionId,
      acquiredAtMs,
      "FAILED",
      err,
      saved.current,
    );
    if (finish === "lost") throw await leaseLost();
    throw err;
  }
  renewal.stop();
  if (renewal.signal.aborted) throw await leaseLost();
  const outcome = runOutcomeOfJob(jobOutcome(result));
  const finish = await recordJobFinish(
    jobName,
    delegate,
    executionId,
    acquiredAtMs,
    outcome,
    outcome === "FAILED" || outcome === "PARTIAL"
      ? new Error(`Job returned ${outcome}`)
      : undefined,
    checkpointOf(result) ?? saved.current,
  );
  // A takeover between the last renewal and the finish shows only here.
  if (finish === "lost") throw await leaseLost();
  return result;
}

/** Renews the lease every third of its TTL; `signal` aborts when a renewal finds the row no longer RUNNING. */
function startLeaseRenewal(
  jobName: string,
  delegate: SystemJobExecutionDelegate,
  executionId: string,
  ttlMs: number,
): { stop: () => void; signal: AbortSignal; lose: () => CronLeaseLostError } {
  const controller = new AbortController();
  // Bound here: a timer callback is not guaranteed to run inside the run's async context.
  const run = currentRun();
  let stopped = false;
  let lost: CronLeaseLostError | null = null;
  /** Aborts the signal and counts the loss once, however it was found. */
  const lose = (): CronLeaseLostError => {
    if (lost) return lost;
    lost = new CronLeaseLostError(jobName, executionId);
    controller.abort(lost);
    if (run) run.counters.leaseLost += 1;
    else noteCounter("leaseLost");
    console.warn(`[${jobName}] cron lock ownership lost`);
    try {
      Sentry.logger.warn("cron lock ownership lost", { jobName, executionId });
      Sentry.metrics.count("cron.lock_ownership_lost", 1, {
        attributes: { job_name: jobName },
      });
    } catch {
      // Telemetry must never break cron execution.
    }
    return lost;
  };
  const timer = setInterval(
    async () => {
      if (stopped || controller.signal.aborted) return;
      try {
        const res = await delegate.updateMany({
          where: { id: executionId, status: "RUNNING" },
          data: { startedAt: new Date() },
        });
        // A renewal in flight when the run finished matches its own finish write.
        if (res.count === 0 && !stopped) lose();
      } catch (err) {
        console.warn(`[${jobName}] cron lock renewal error:`, err);
      }
    },
    Math.max(1_000, Math.floor(ttlMs / 3)),
  );
  timer.unref?.();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    signal: controller.signal,
    lose,
  };
}
