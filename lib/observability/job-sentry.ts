/**
 * Sentry bootstrap for bare-Node job processes and Netlify background functions.
 *
 * Next's instrumentation hook never runs there, so nothing calls `Sentry.init`
 * and every `captureException` would be a silent no-op. The caller owns both
 * halves: `initJobSentry()` before the work, `flushJobSentry()` in a `finally`
 * after it, because the SDK batches over HTTP and the process can end before
 * the transport drains. A body must never call `process.exit()`: it skips the
 * flush.
 *
 * `Sentry.init` runs after every module import has been evaluated, so
 * OpenTelemetry auto-instrumentation has nothing left to patch: explicit
 * `captureException`, `captureMessage` and `Sentry.logger` calls work, but there
 * are NO spans and NO automatic breadcrumbs. `tracesSampleRate` is pinned to 0
 * below to say so out loud.
 */

// Core exposes these generic APIs as real named exports to native ESM workers.
import * as Sentry from "@sentry/core";
import { initSentry } from "@/sentry.shared.config";

/** Drain budget: a failing run can have queued several events. */
export const JOB_FLUSH_TIMEOUT_MS = 5_000;

/**
 * Jobs emit no spans at all (see the header), so sampling traces at the app's
 * rate would be meaningless. Pinning it also closes a real trap: the app's rate
 * keys off NODE_ENV, which a bare `tsx` process does not set, so jobs would
 * otherwise resolve to 100% while reporting `environment: production`.
 */
const JOB_TRACES_SAMPLE_RATE = 0;

/** Sentry environments that mean "a developer's machine", not a deployment. */
const LOCAL_SENTRY_ENVIRONMENTS = new Set(["development", "test", "local"]);

/**
 * #901 kept a developer's `.env` DSN from flooding the shared production
 * project during `next dev`, by gating on NODE_ENV. That gate does not hold
 * here: a bare `npx tsx jobs/…` process has no NODE_ENV at all, so it reads as
 * "not development" and passes. Sixteen jobs load `dotenv/config`, the local
 * `.env` carries a real DSN, and the runbook documents running jobs locally as
 * normal debugging — so without this, every local run shipped to production.
 *
 * The Sentry environment is the signal that actually distinguishes the two: the
 * workflows set it to `production`, a developer's `.env` sets `development`.
 */
function isDeployedJobEnvironment(): boolean {
  const environment = process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
  if (!environment) return false;
  return !LOCAL_SENTRY_ENVIRONMENTS.has(environment);
}

let initialised = false;

/** Idempotent — job modules import one another, and tests re-enter this. */
export function initJobSentry(): void {
  if (initialised) return;
  initialised = true;
  try {
    const deployed = isDeployedJobEnvironment();
    if (!deployed) {
      // Loud on purpose: a workflow that forgot the env var looks identical to
      // a laptop from in here, and silence is what this whole PR is about.
      console.log(
        `[job-sentry] disabled — NEXT_PUBLIC_SENTRY_ENVIRONMENT is ${
          process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? "unset"
        }, which is not a deployed environment. Errors will not reach Sentry.`,
      );
    }
    // Reuse the app's single init: DSN, environment and PII (#901) must not
    // fork into a second, drifting definition. The overrides only ever NARROW
    // it — when the shared config says disabled (no DSN), it stays disabled.
    initSentry({
      ...(deployed ? {} : { enabled: false }),
      tracesSampleRate: JOB_TRACES_SAMPLE_RATE,
    });
  } catch (err) {
    // Telemetry setup failing must not stop the job doing its actual work, and
    // must not surface as an unhandled rejection either.
    console.error("[job-sentry] init failed; job runs uninstrumented:", err);
  }
}

/**
 * Drain the transport. Never throws: a job that completed its work must not go
 * red because telemetry could not be delivered.
 */
export async function flushJobSentry(
  timeoutMs: number = JOB_FLUSH_TIMEOUT_MS,
): Promise<void> {
  try {
    // flush RESOLVES false on timeout — it does not throw — and the queued
    // events are gone. That is silent loss, the exact failure this module
    // exists to remove, so the run has to say so in the log it leaves behind.
    const drained = await Sentry.flush(timeoutMs);
    if (!drained) {
      console.warn(
        `[job-sentry] flush timed out after ${timeoutMs}ms; queued events were dropped`,
      );
    }
  } catch (err) {
    console.warn("[job-sentry] flush failed:", err);
  }
}
