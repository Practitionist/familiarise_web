/**
 * Maintenance Mode Guard — Cron & Background Job Utility
 */

import { maintenanceRedis } from "@/lib/redis";
import { z } from "zod";
import type { MaintenanceState } from "@/lib/maintenance";
import {
  MAINTENANCE_CACHE_MS,
  REDIS_KEYS,
  mirrorBehindIntent,
} from "@/lib/maintenance-keys";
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
 * Pass `{ bypassCache: true }` for uncached reads on admin/money-gate paths, and
 * `requireCurrentMirror` for a money write: null unless the mirror is readable and current too.
 */
export async function readMaintenancePhase(
  jobName = "maintenance",
  options?: { bypassCache?: boolean; requireCurrentMirror?: boolean },
): Promise<string | null> {
  const now = Date.now();
  if (
    !options?.bypassCache &&
    !options?.requireCurrentMirror &&
    phaseCacheHasValue &&
    now - phaseCachedAt < phaseCacheTtlMs
  ) {
    return phaseCachedValue;
  }

  const { phase, fromWindow, mirrorCurrent } = await readWindowPhase(jobName);
  phaseCachedValue = phase;
  phaseCacheHasValue = true;
  phaseCachedAt = now;
  phaseCacheTtlMs = fromWindow ? PHASE_CACHE_MS : PHASE_FAILURE_CACHE_MS;
  return options?.requireCurrentMirror && !mirrorCurrent ? null : phase;
}

/** The window fields the edge reads from the Redis config key; the writer and the reader's comparison share them. */
export function mirrorConfigOf(state: {
  reason: string | null;
  estimatedEnd: string | null;
  bypassSecret: string | null;
}) {
  return {
    reason: state.reason,
    estimatedEnd: state.estimatedEnd,
    bypassSecret: state.bypassSecret,
  };
}

const mirrorConfigSchema = z.object({
  reason: z.string().nullable().optional(),
  estimatedEnd: z.string().nullable().optional(),
  bypassSecret: z.string().nullable().optional(),
});

function parseMirrorConfig(raw: unknown) {
  if (typeof raw !== "string") return mirrorConfigSchema.safeParse(raw);
  try {
    return mirrorConfigSchema.safeParse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Whether `[phase, config]` read from Redis says what the window says; OFF ignores config. */
function mirrorMatchesWindow(
  state: MaintenanceState,
  mirror: readonly unknown[],
): boolean {
  if (mirror[0] !== state.phase) return false;
  if (state.phase === "OFF") return true;
  const parsed = parseMirrorConfig(mirror[1]);
  if (!parsed?.success) return false;
  const want = mirrorConfigOf(state);
  return (Object.keys(want) as (keyof typeof want)[]).every(
    (key) => (parsed.data[key] ?? null) === want[key],
  );
}

// The maintenance client aborts the read after 1 s with no retry, so the caller never waits past it.
function readMirrorFromRedis(): Promise<unknown[]> {
  return maintenanceRedis.mget<unknown[]>(
    REDIS_KEYS.PHASE,
    REDIS_KEYS.CONFIG,
    REDIS_KEYS.REVISION,
    REDIS_KEYS.INTENT,
  );
}

// Imported lazily: lib/maintenance imports this module's cache invalidator.
async function readWindowFromPostgres() {
  const maintenance = await import("@/lib/maintenance");
  return { maintenance, state: await maintenance.getMaintenanceState() };
}

async function readWindowPhase(jobName: string): Promise<{
  phase: Phase | null;
  fromWindow: boolean;
  mirrorCurrent: boolean;
}> {
  const [windowResult, mirrorResult] = await Promise.allSettled([
    readWindowFromPostgres(),
    readMirrorFromRedis(),
  ]);

  if (windowResult.status === "fulfilled") {
    const { maintenance, state } = windowResult.value;
    if (mirrorResult.status === "rejected") {
      reportPhaseReadFailure(jobName, "Redis mirror", mirrorResult.reason);
      return { phase: state.phase, fromWindow: true, mirrorCurrent: false };
    }
    const [, , revision, intent] = mirrorResult.value;
    if (
      mirrorMatchesWindow(state, mirrorResult.value) &&
      !mirrorBehindIntent(revision, intent)
    )
      return { phase: state.phase, fromWindow: true, mirrorCurrent: true };
    // The edge reads only the mirror; a publish that failed or landed late is rewritten here.
    // The repair re-reads the window under the lock; that snapshot answers, so a current mirror
    // is never paired with a phase read before a transition committed.
    let phase = state.phase;
    let mirrorCurrent = false;
    try {
      const published = await maintenance.publishMaintenanceMirror();
      if (published) phase = published.phase;
      mirrorCurrent =
        published !== null &&
        published.applied &&
        !mirrorBehindIntent(published.revision, intent);
      // An intent no committed transition reached (its transaction failed after recording it)
      // keeps money and booking writes closed until the next transition; tell a person.
      if (published && mirrorBehindIntent(published.revision, intent))
        captureThrottled(
          "maintenance-cron:mirror-behind-intent",
          new Error(
            "Maintenance mirror is behind an intent no committed transition reached; retry the maintenance control",
          ),
          { subsystem: "maintenance", expected: false },
        );
    } catch (error) {
      reportPhaseReadFailure(jobName, "mirror repair", error);
    }
    return { phase, fromWindow: true, mirrorCurrent };
  }

  // Without Postgres, a mirror behind its recorded intent may show a superseded phase.
  const mirrorPhase =
    mirrorResult.status === "fulfilled" &&
    !mirrorBehindIntent(mirrorResult.value[2], mirrorResult.value[3])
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
  return { phase, fromWindow: false, mirrorCurrent: false };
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
