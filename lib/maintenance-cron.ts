/**
 * Maintenance Mode Guard — Cron & Background Job Utility
 */

import redis from "@/lib/redis";
import { z } from "zod";
import { MAINTENANCE_CACHE_MS, REDIS_KEYS } from "@/lib/maintenance-keys";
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

const PHASE_CACHE_MS = MAINTENANCE_CACHE_MS;
const PHASE_FAILURE_CACHE_MS = 5_000;
const phaseSchema = z.enum(["OFF", "DEGRADED", "OFFLINE"]);
type Phase = z.infer<typeof phaseSchema>;
let phaseCacheTtlMs = PHASE_CACHE_MS;
let phaseCachedAt = 0;
let phaseCachedValue: string | null = null;
let phaseCacheHasValue = false;

/**
 * The platform phase, cached 15s: the Postgres window decides, and the Redis mirror
 * answers only while Postgres cannot (held 5s); null when neither can.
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

  const { phase, fromWindow } = await readWindowPhase(jobName);
  phaseCachedValue = phase;
  phaseCacheHasValue = true;
  phaseCachedAt = now;
  phaseCacheTtlMs = fromWindow ? PHASE_CACHE_MS : PHASE_FAILURE_CACHE_MS;
  return phase;
}

// The shared Upstash client retries with backoff and has no request timeout.
const MAINTENANCE_REDIS_DEADLINE_MS = 1_000;

export function withRedisDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Maintenance Redis call timed out")),
      MAINTENANCE_REDIS_DEADLINE_MS,
    );
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

async function readWindowPhase(
  jobName: string,
): Promise<{ phase: Phase | null; fromWindow: boolean }> {
  const mirrorRead = withRedisDeadline(
    redis.mget<unknown[]>(REDIS_KEYS.PHASE, REDIS_KEYS.CONFIG),
  );
  // Imported lazily: lib/maintenance imports this module's cache invalidator.
  const windowRead = import("@/lib/maintenance").then(async (maintenance) => ({
    maintenance,
    state: await maintenance.getMaintenanceState(),
  }));
  const [windowResult, mirrorResult] = await Promise.allSettled([
    windowRead,
    mirrorRead,
  ]);

  if (windowResult.status === "fulfilled") {
    const { maintenance, state } = windowResult.value;
    if (
      mirrorResult.status === "fulfilled" &&
      !maintenance.mirrorMatchesWindow(state, mirrorResult.value)
    ) {
      // The edge reads only the mirror; a publish that failed or landed late is rewritten here.
      await maintenance
        .publishMaintenanceMirror()
        .catch((error: unknown) =>
          reportPhaseReadFailure(jobName, "mirror repair", error),
        );
    }
    if (mirrorResult.status === "rejected")
      reportPhaseReadFailure(jobName, "Redis mirror", mirrorResult.reason);
    return { phase: state.phase, fromWindow: true };
  }

  const mirrorPhase =
    mirrorResult.status === "fulfilled"
      ? phaseSchema.safeParse(mirrorResult.value[0])
      : null;
  const phase = mirrorPhase?.success ? mirrorPhase.data : null;
  reportPhaseReadFailure(
    jobName,
    phase === null
      ? "Postgres window and Redis mirror, refusing mutation"
      : `Postgres window, using Redis phase ${phase}`,
    windowResult.reason,
  );
  return { phase, fromWindow: false };
}

function reportPhaseReadFailure(
  jobName: string,
  what: string,
  error: unknown,
): void {
  console.warn(
    `[${jobName}] Could not read maintenance state: ${what} (${
      error instanceof Error ? error.message : String(error)
    })`,
  );
  captureThrottled(
    "maintenance-cron:readMaintenancePhase",
    error instanceof Error ? error : new Error(String(error)),
    { subsystem: "maintenance", expected: false },
  );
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

export async function assertNotInMaintenance(jobName: string): Promise<void> {
  const phase = await readMaintenancePhase(jobName);
  if (phase === null) throw new MaintenanceUnavailableError();
  const blocking = blockingPhaseFor(phase, jobName);
  if (blocking) throw new MaintenanceActiveError(jobName, blocking);
}
