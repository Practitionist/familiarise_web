import type { Db, Tx } from "@/lib/prisma";
import { CLEANUP_JOB_BUILDERS } from "@/lib/cron/cleanup-registry";
import { readPendingAges } from "@/lib/cron/pending-ages";
import type { PendingAges } from "@/lib/observability/betterstack-telemetry";

/** No probe statement starts after this budget; a target the budget never reached is dispatched. */
export const IDLE_PROBE_BUDGET_MS = 2_000;

/**
 * Postgres cancels any one probe statement after this, so probing ends by 2.75 s;
 * with the claim insert and the idle write the reply leaves ~2 s of the 5 s claim timeout for a cold start.
 */
export const IDLE_PROBE_STATEMENT_TIMEOUT_MS = 750;

export interface TickProbe {
  /** Due targets whose probe found no work. */
  idle: string[];
}

/**
 * The due targets whose idle probe found no work. Probes run one at a time in
 * one transaction whose `SET LOCAL statement_timeout` holds through the
 * transaction pooler. A probe that throws, a cancelled statement or an
 * always-run job keeps its target; a failed statement aborts the transaction,
 * so probing stops there.
 */
export async function probeTick(
  due: readonly string[],
  db: Db,
  now = new Date(),
  deadline = Date.now() + IDLE_PROBE_BUDGET_MS,
): Promise<TickProbe> {
  const outOfTime = () => Date.now() >= deadline;
  const probes = due.flatMap((name) => {
    const probe = Object.hasOwn(CLEANUP_JOB_BUILDERS, name)
      ? CLEANUP_JOB_BUILDERS[name].idle
      : null;
    return probe && "hasWork" in probe
      ? [{ name, hasWork: probe.hasWork }]
      : [];
  });
  const result: TickProbe = { idle: [] };
  const failed: string[] = [];
  try {
    await boundedTransaction(db, deadline, async (tx) => {
      for (const { name, hasWork } of probes) {
        if (outOfTime()) break;
        try {
          if (!(await hasWork(tx, now, outOfTime))) result.idle.push(name);
        } catch {
          failed.push(name);
          break;
        }
      }
    });
  } catch {
    // Every answer read before the failure stands; the rest are dispatched.
  }
  if (failed.length > 0) {
    console.warn(
      JSON.stringify({ event: "idle-probe-failed", targets: failed }),
    );
  }
  return result;
}

/**
 * The queue gauges, read in their own bounded transaction outside slot
 * admission; null when the budget ran out or a statement failed.
 */
export async function samplePendingAges(
  db: Db,
  now = new Date(),
  deadline = Date.now() + IDLE_PROBE_BUDGET_MS,
): Promise<PendingAges | null> {
  const outOfTime = () => Date.now() >= deadline;
  try {
    return await boundedTransaction(db, deadline, (tx) =>
      readPendingAges(tx, now, outOfTime),
    );
  } catch {
    console.warn(JSON.stringify({ event: "pending-ages-failed" }));
    return null;
  }
}

/** One transaction that starts nothing past `deadline` and cancels any statement after the statement timeout. */
async function boundedTransaction<T>(
  db: Db,
  deadline: number,
  fn: (tx: Tx) => Promise<T | null>,
): Promise<T | null> {
  if (Date.now() >= deadline) return null;
  const remaining = Math.max(1, deadline - Date.now());
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(IDLE_PROBE_STATEMENT_TIMEOUT_MS)}, true)`;
      return fn(tx);
    },
    {
      maxWait: remaining,
      timeout: remaining + IDLE_PROBE_STATEMENT_TIMEOUT_MS,
    },
  );
}
