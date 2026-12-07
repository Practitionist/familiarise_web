/**
 * Maintenance Mode Guard — Cron & Background Job Utility
 */

import redis from "@/lib/redis";
import { z } from "zod";
import { REDIS_KEYS } from "@/lib/maintenance-keys";
import { flushJobSentry } from "@/lib/observability/job-sentry";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import { FINANCIAL_JOB_NAMES } from "@/lib/cron/financial-jobs";

export { FINANCIAL_JOB_NAMES } from "@/lib/cron/financial-jobs";

export type BlockingMaintenancePhase = "OFFLINE" | "DEGRADED";

export class MaintenanceActiveError extends Error {
  readonly httpStatus = 503;
  readonly phase: BlockingMaintenancePhase;
  readonly jobName: string;

  constructor(jobName: string, phase: BlockingMaintenancePhase) {
    super(
      phase === "OFFLINE"
        ? `Maintenance mode is OFFLINE — ${jobName} is unavailable while the database may be mid-migration`
        : `Maintenance mode is DEGRADED — ${jobName} is a financial job and is unavailable until maintenance ends`,
    );
    this.name = "MaintenanceActiveError";
    this.jobName = jobName;
    this.phase = phase;
  }
}

export class MaintenanceUnavailableError extends Error {
  readonly httpStatus = 503;
  constructor() {
    super("Maintenance state is unreadable; mutations are paused");
    this.name = "MaintenanceUnavailableError";
  }
}

// The shared client retries with backoff and no per-request timeout, so a stalled Upstash is cut off here.
const PHASE_REDIS_TIMEOUT_MS = 1_000;
const PHASE_CACHE_MS = 60_000;
const PHASE_FAILURE_CACHE_MS = 5_000;
let phaseCacheTtlMs = PHASE_CACHE_MS;
let phaseCachedAt = 0;
let phaseCachedValue: string | null = null;
let phaseCacheHasValue = false;

/**
 * Read `maintenance:phase` from Redis with a 60s success cache. When Redis fails
 * or the key is absent, the Postgres window it mirrors answers; null only when both fail.
 * Pass `{ bypassCache: true }` for uncached reads on admin/money-gate paths.
 */
export async function readMaintenancePhase(
  jobName = "maintenance",
  options?: { bypassCache?: boolean },
): Promise<string | null> {
  const now = Date.now();
  if (
    !options?.bypassCache &&
    phaseCacheHasValue &&
    now - phaseCachedAt < phaseCacheTtlMs
  ) {
    return phaseCachedValue;
  }

  try {
    const raw = await readPhaseFromRedis();
    const phase = z.enum(["OFF", "DEGRADED", "OFFLINE"]).parse(raw);
    phaseCachedValue = phase;
    phaseCacheHasValue = true;
    phaseCachedAt = now;
    phaseCacheTtlMs = PHASE_CACHE_MS;
    return phase;
  } catch (error) {
    const fallback = await readPhaseFromPostgres();
    console.warn(
      `[${jobName}] Could not read maintenance state from Redis (${
        error instanceof Error ? error.message : String(error)
      }) — ${fallback === null ? "Postgres unreadable too, refusing mutation" : `using Postgres phase ${fallback}`}`,
    );
    // A fallback answer, like a failure, is held 5s so Redis is retried soon.
    phaseCachedValue = fallback;
    phaseCacheHasValue = true;
    phaseCachedAt = now;
    phaseCacheTtlMs = PHASE_FAILURE_CACHE_MS;
    captureThrottled(
      "maintenance-cron:readMaintenancePhase",
      error instanceof Error ? error : new Error(String(error)),
      { subsystem: "maintenance", expected: false },
    );
    return fallback;
  }
}

async function readPhaseFromRedis(): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      redis.get<string>(REDIS_KEYS.PHASE),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Redis phase read timed out")),
          PHASE_REDIS_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Imported lazily: lib/maintenance imports this module's cache invalidator.
async function readPhaseFromPostgres(): Promise<string | null> {
  try {
    const { getMaintenanceState } = await import("@/lib/maintenance");
    return (await getMaintenanceState()).phase;
  } catch {
    return null;
  }
}

export function invalidateMaintenancePhaseCache(): void {
  phaseCachedAt = 0;
  phaseCachedValue = null;
  phaseCacheHasValue = false;
  phaseCacheTtlMs = PHASE_CACHE_MS;
}

export const resetMaintenancePhaseCacheForTesting =
  invalidateMaintenancePhaseCache;

function blockingPhaseFor(
  phase: string | null,
  jobName: string,
): BlockingMaintenancePhase | null {
  if (phase === "OFFLINE") return "OFFLINE";
  if (phase === "DEGRADED" && FINANCIAL_JOB_NAMES.has(jobName)) {
    return "DEGRADED";
  }
  return null;
}

export async function abortIfMaintenance(jobName: string): Promise<void> {
  const phase = await readMaintenancePhase(jobName);
  if (phase === null) throw new MaintenanceUnavailableError();
  const blocking = blockingPhaseFor(phase, jobName);

  if (blocking === "OFFLINE") {
    console.log(
      `[${jobName}] Maintenance mode is OFFLINE — skipping job to protect DB during migration`,
    );
  } else if (blocking === "DEGRADED") {
    console.log(
      `[${jobName}] Maintenance mode is DEGRADED — skipping financial job to protect payment integrity`,
    );
  } else {
    if (phase === "DEGRADED") {
      console.log(
        `[${jobName}] Maintenance mode is DEGRADED — proceeding (non-financial job)`,
      );
    }
    return;
  }

  await flushJobSentry();
  process.exit(0);
}

export async function assertNotInMaintenance(jobName: string): Promise<void> {
  const phase = await readMaintenancePhase(jobName);
  if (phase === null) throw new MaintenanceUnavailableError();
  const blocking = blockingPhaseFor(phase, jobName);
  if (blocking) throw new MaintenanceActiveError(jobName, blocking);
}
