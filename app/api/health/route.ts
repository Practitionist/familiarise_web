import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";

import { measureEventLoopStall, probeWithStallRetry } from "@/lib/health/probe";
import { getMaintenanceState, type MaintenanceState } from "@/lib/maintenance";
import { readMaintenancePhase } from "@/lib/maintenance-cron";
import { MaintenancePhase } from "@prisma/client";
import { getStreamStatus } from "@/lib/stream/health";
import prisma from "@/lib/prisma";
import { TICK_CLAIM_JOB } from "@/lib/cron/schedule";
import redis, { isMockRedis, isRedisCircuitOpen } from "@/lib/redis";

type BetterStackHealth = {
  configured: boolean;
  reachable: boolean | null;
  monitors?: { name: string; status: string }[];
};

const BETTERSTACK_CACHE_TTL_MS = 60_000;
// Module-level cache: instance-local in serverless (each cold start resets).
// Acceptable here — just prevents redundant BetterStack API calls within a warm instance.
let betterStackCache: { at: number; value: BetterStackHealth } | null = null;

async function checkBetterStack(): Promise<{
  configured: boolean;
  reachable: boolean | null;
  monitors?: { name: string; status: string }[];
}> {
  const now = Date.now();
  if (
    betterStackCache &&
    now - betterStackCache.at < BETTERSTACK_CACHE_TTL_MS
  ) {
    return betterStackCache.value;
  }

  const apiKey = process.env.BETTERSTACK_API_KEY;
  if (!apiKey) {
    const value = { configured: false, reachable: null };
    betterStackCache = { at: now, value };
    return value;
  }

  try {
    const res = await fetch("https://uptime.betterstack.com/api/v2/monitors", {
      headers: { Authorization: `Bearer ${apiKey}` },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      const value = { configured: true, reachable: false };
      betterStackCache = { at: now, value };
      return value;
    }

    const data = await res.json();
    const monitors = (data?.data ?? []).map(
      (m: { attributes: { url: string; status: string } }) => ({
        name: m.attributes.url,
        status: m.attributes.status,
      }),
    );

    const value = { configured: true, reachable: true, monitors };
    betterStackCache = { at: now, value };
    return value;
  } catch {
    const value = { configured: true, reachable: false };
    betterStackCache = { at: now, value };
    return value;
  }
}

// Cron dead-man threshold. Only a successful locked job run refreshes `cron:heartbeat:last`
// (lib/cron/with-cron-lock.ts), so 45 minutes stale means the fleet stopped or every run is failing.
const CRON_HEARTBEAT_STALE_MS = 45 * 60 * 1000;

type CronHeartbeat = {
  configured: boolean;
  lastRunAt: string | null;
  /**
   * `null` until the fleet has written its first heartbeat, or when the stored
   * timestamp will not parse. `"unknown"` when the probe itself failed, which
   * is a different fact and used to be reported as the same one: the Redis-error
   * path returned a byte-identical `{configured:true, lastRunAt:null,
   * stale:null}` to the never-run-yet path, so a monitor could not tell a fleet
   * that has never started from a heartbeat we simply could not read.
   */
  stale: boolean | "unknown" | null;
  /** True only on the probe-failed path, so an alert rule can key on it. */
  probeError?: boolean;
};

type RedisStatus = {
  status: "ok" | "degraded";
  /** Generic code only: the route is public, so no vendor class or message. #1822 */
  reason?:
    "QUOTA_EXCEEDED" | "UNAVAILABLE" | "CIRCUIT_OPEN" | "MOCK_IN_PRODUCTION";
};

function redisOk(): RedisStatus {
  // The breaker is in-memory: an open one fails locks fast even if this GET succeeded.
  return isRedisCircuitOpen()
    ? { status: "degraded", reason: "CIRCUIT_OPEN" }
    : { status: "ok" };
}

function pickFresherTimestamp(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  if (!a && !b) return null;
  if (!a) return b ?? null;
  if (!b) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

async function readLatestCompletedCronExecutionAt(): Promise<string | null> {
  try {
    const delegate = (
      prisma as unknown as {
        systemJobExecution?: {
          findFirst?: (args: {
            where: {
              status: "COMPLETED";
              OR: [
                { jobName: { not: string } },
                { result: { path: string[]; gt: number } },
              ];
            };
            orderBy: { startedAt: "desc" };
            select: { startedAt: true };
          }) => Promise<{ startedAt: Date | string } | null>;
        };
      }
    ).systemJobExecution;
    if (typeof delegate?.findFirst !== "function") return null;
    // A bare slot claim proves only that the ticker fired; one that skipped idle jobs proves their probes ran.
    const latest = await delegate.findFirst({
      where: {
        status: "COMPLETED",
        OR: [
          { jobName: { not: TICK_CLAIM_JOB } },
          { result: { path: ["idleCount"], gt: 0 } },
        ],
      },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true },
    });
    if (!latest?.startedAt) return null;
    return latest.startedAt instanceof Date
      ? latest.startedAt.toISOString()
      : String(latest.startedAt);
  } catch {
    return null;
  }
}

// The shared Upstash client retries with backoff and has no request timeout, so a stall is cut off here.
const REDIS_PROBE_DEADLINE_MS = 1_000;

async function withRedisDeadline<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Redis probe timed out")),
          REDIS_PROBE_DEADLINE_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// #1822 Q-7 — the heartbeat GET doubles as the Redis probe, so a quota
// failure (`UpstashError: ERR max requests limit exceeded`) costs no extra command.
async function checkCronHeartbeat(): Promise<{
  cron: CronHeartbeat;
  redis: RedisStatus;
}> {
  if (isMockRedis()) {
    return {
      cron: { configured: false, lastRunAt: null, stale: null },
      // In-memory locks on a production build are not real locks.
      redis:
        process.env.NODE_ENV === "production"
          ? { status: "degraded", reason: "MOCK_IN_PRODUCTION" }
          : { status: "ok" },
    };
  }
  try {
    const [redisLastRunAt, dbLastRunAt] = await Promise.all([
      withRedisDeadline(redis.get<string>("cron:heartbeat:last")),
      readLatestCompletedCronExecutionAt(),
    ]);
    const lastRunAt = pickFresherTimestamp(redisLastRunAt, dbLastRunAt);
    if (!lastRunAt) {
      return {
        cron: { configured: true, lastRunAt: null, stale: null },
        redis: redisOk(),
      };
    }
    const age = Date.now() - Date.parse(lastRunAt);
    return {
      cron: {
        configured: true,
        lastRunAt,
        stale: Number.isFinite(age) ? age > CRON_HEARTBEAT_STALE_MS : null,
      },
      redis: redisOk(),
    };
  } catch (err) {
    Sentry.logger.warn("Cron heartbeat probe failed", {
      tags: { subsystem: "api" },
      extra: { message: err instanceof Error ? err.message : String(err) },
    });
    return {
      cron: {
        configured: true,
        lastRunAt: null,
        stale: "unknown",
        probeError: true,
      },
      redis: {
        status: "degraded",
        reason: /max requests limit/i.test(String(err))
          ? "QUOTA_EXCEEDED"
          : "UNAVAILABLE",
      },
    };
  }
}

// Above the ~3 s pg connect budget in lib/prisma.ts, well under the function
// ceiling. Armed AFTER the stall yield below, so it measures the database.
const DB_PROBE_BUDGET_MS = 5_000;

// A yield that takes longer than this was not a yield. Warm instances measure
// 0–2 ms; #1124's stall is 24 000–39 000 ms; nothing lives in between.
const STALL_REPORT_THRESHOLD_MS = 1_000;

// A failing maintenance read (schema fault) must not 500 the probe: report OFF and degrade.
async function readMaintenanceState(): Promise<{
  state: Pick<MaintenanceState, "phase" | "reason" | "estimatedEnd">;
  ok: boolean;
}> {
  try {
    return { state: await getMaintenanceState(), ok: true };
  } catch (err) {
    Sentry.logger.warn("Maintenance state probe failed", {
      tags: { subsystem: "api" },
      extra: { message: err instanceof Error ? err.message : String(err) },
    });
    return {
      state: { phase: MaintenancePhase.OFF, reason: null, estimatedEnd: null },
      ok: false,
    };
  }
}

async function probeDatabase(): Promise<{
  database: "connected" | "unreachable";
  latencyMs: number;
  retried: boolean;
}> {
  const outcome = await probeWithStallRetry(
    // ORM connectivity probe (no raw SQL) — a cheap LIMIT 1 read proves the
    // connection is alive; null (empty table) still means "connected".
    () => prisma.user.findFirst({ select: { id: true } }),
    DB_PROBE_BUDGET_MS,
  );
  if (!outcome.ok) {
    const err = outcome.error;
    Sentry.logger.warn("DB health probe failed", {
      tags: { subsystem: "api" },
      extra: {
        message: err instanceof Error ? err.message : String(err),
        elapsedMs: outcome.elapsedMs,
        timedOut: outcome.timedOut,
        retried: outcome.retried,
      },
    });
  }
  return {
    database: outcome.ok ? "connected" : "unreachable",
    latencyMs: outcome.elapsedMs,
    retried: outcome.retried,
  };
}

export async function GET(request: Request) {
  const includeBetterStack =
    new URL(request.url).searchParams.get("includeBetterStack") === "1";

  // #1557 / #1124 — first thing, before any timer is armed: absorb the
  // cold-instance stall and measure it. Everything below runs on a loop that
  // is actually running. See lib/health/probe.ts for why the order matters.
  const eventLoopStallMs = await measureEventLoopStall();
  const processUptimeMs = Math.round(process.uptime() * 1000);
  if (eventLoopStallMs > STALL_REPORT_THRESHOLD_MS) {
    Sentry.logger.warn("Cold-instance event-loop stall", {
      tags: { subsystem: "api" },
      extra: { eventLoopStallMs, processUptimeMs },
    });
  }

  const {
    database,
    latencyMs: databaseLatencyMs,
    retried,
  } = await probeDatabase();

  const [maintenance, stream, betterstack, heartbeat] = await Promise.all([
    readMaintenanceState(),
    // #473 — the last unmet acceptance criterion on that issue. The breaker
    // existed but nothing surfaced its state, so a Stream outage was invisible
    // until users reported it.
    getStreamStatus(),
    includeBetterStack
      ? checkBetterStack()
      : Promise.resolve({
          configured: Boolean(process.env.BETTERSTACK_API_KEY),
          reachable: null,
        }),
    checkCronHeartbeat(),
    // A Node phase read on production rewrites a mirror Redis lost; past the cache, every poll reaches that repair.
    readMaintenancePhase("health", { bypassCache: true }),
  ]);
  const { cron, redis: redisStatus } = heartbeat;

  // Stream being down degrades chat and video but leaves booking, payments and
  // every read path working, so it is reported without failing the check.
  // #1822 Q-7 — a Redis quota failure fails closed on every fail-closed cron
  // job and disables every rate limiter, so it degrades the overall status
  // too, not just the database.
  const status =
    database === "unreachable" ||
    redisStatus.status === "degraded" ||
    !maintenance.ok
      ? "degraded"
      : "healthy";

  // Readiness: only an unreachable database is 503; Redis-only faults stay 200 because jobs and the edge fall back.
  const httpStatus = database === "unreachable" ? 503 : 200;

  // Only a healthy answer is cached, for 30 s and never served stale, so a 503 reaches the monitor within 30 s.
  const cacheControl =
    status === "healthy" && !includeBetterStack
      ? "public, s-maxage=30"
      : "no-store";

  return NextResponse.json(
    {
      status,
      database,
      // #1124's stall is a platform latency, not a dependency failure: it is
      // reported here, and in the Sentry log above, but never changes `status`.
      platform: {
        eventLoopStallMs,
        processUptimeMs,
        databaseLatencyMs,
        databaseProbeRetried: retried,
      },
      maintenance: {
        phase: maintenance.state.phase,
        reason: maintenance.state.reason,
        estimatedEnd: maintenance.state.estimatedEnd,
      },
      stream,
      betterstack,
      cron,
      redis: redisStatus,
      timestamp: new Date().toISOString(),
    },
    {
      status: httpStatus,
      headers: {
        "Cache-Control": cacheControl,
        // Keyed on the flag, or a cached plain probe answers a `?includeBetterStack=1` call.
        "Netlify-Vary": "query=includeBetterStack",
      },
    },
  );
}
