/**
 * @vitest-environment node
 */

/**
 * #1557 / #1124 — `/api/health` on a cold instance.
 *
 * The route used to arm its database deadline, hit the instance's first-await
 * stall, and report `database: "unreachable"` because the deadline woke before
 * the query ran. Now it yields first, measures the yield, and arms nothing
 * until the loop is back. The pins: a block that lands on that first yield is
 * reported under `platform.eventLoopStallMs` and does NOT touch `database` or
 * `status`; a database that really fails still does.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findFirst: vi.fn() },
    systemJobExecution: { findFirst: vi.fn() },
  },
}));

vi.mock("../../lib/redis", () => ({
  __esModule: true,
  default: { get: vi.fn() },
  isMockRedis: vi.fn(() => true),
  isRedisCircuitOpen: vi.fn(() => false),
}));

vi.mock("../../lib/maintenance", () => ({
  getMaintenanceState: vi.fn(async function () {
    return {
      phase: "OFF",
      reason: null,
      estimatedEnd: null,
      bypassSecret: null,
      betterstackIncidentId: null,
    };
  }),
}));

const readMaintenancePhase = vi.hoisted(() =>
  vi.fn(async (_job: string, _options?: { bypassCache?: boolean }) => "OFF"),
);
vi.mock("../../lib/maintenance-cron", () => ({
  readMaintenancePhase: (job: string, options?: { bypassCache?: boolean }) =>
    readMaintenancePhase(job, options),
}));

vi.mock("../../lib/stream/health", () => ({
  getStreamStatus: vi.fn(async function () {
    return {
      configured: true,
      reachable: true,
      breakerOpen: false,
      latencyMs: 12,
    };
  }),
}));

import * as Sentry from "@sentry/nextjs";

import { getMaintenanceState } from "../../lib/maintenance";
import { GET } from "../../app/api/health/route";
import { GET as LIVE } from "../../app/api/health/live/route";
import prisma from "@/lib/prisma";
import redis, { isMockRedis, isRedisCircuitOpen } from "@/lib/redis";

const findFirst = prisma.user.findFirst as unknown as Mock;
const jobFindFirst = prisma.systemJobExecution.findFirst as unknown as Mock;
const warn = Sentry.logger.warn as Mock;
const mockIsMockRedis = isMockRedis as Mock;
const mockRedisGet = redis.get as Mock;

const request = () => new Request("https://x.test/api/health");

/** Block the loop synchronously for `ms` on its next turn. */
function blockLoopSoon(ms: number): void {
  setTimeout(() => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* busy */
    }
  }, 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  findFirst.mockResolvedValue({ id: "u1" });
  jobFindFirst.mockResolvedValue(null);
  mockIsMockRedis.mockReturnValue(true);
  mockRedisGet.mockReset();
});

describe("GET /api/health", () => {
  it("is healthy with a running loop and a reachable database", async () => {
    const res = await GET(request());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, s-maxage=30");
    expect(body.status).toBe("healthy");
    expect(body.database).toBe("connected");
    // No wall-clock upper bound: the route's own verdict is the Sentry warn below.
    expect(Number.isFinite(body.platform.eventLoopStallMs)).toBe(true);
    expect(body.platform.databaseProbeRetried).toBe(false);
    expect(typeof body.platform.databaseLatencyMs).toBe("number");
    expect(typeof body.platform.processUptimeMs).toBe("number");
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reads the maintenance phase past the cache, which rewrites a mirror Redis lost", async () => {
    await GET(request());

    expect(readMaintenancePhase).toHaveBeenCalledTimes(1);
    expect(readMaintenancePhase).toHaveBeenCalledWith("health", {
      bypassCache: true,
    });
  });

  it("reports a first-await stall under platform and leaves the database verdict alone", async () => {
    // Queued before the handler runs, so it lands on the handler's first
    // yield — the same place #1124's stall lands on a brand-new instance.
    blockLoopSoon(60);

    const res = await GET(request());
    const body = await res.json();

    expect(body.platform.eventLoopStallMs).toBeGreaterThanOrEqual(55);
    expect(body.database).toBe("connected");
    expect(body.status).toBe("healthy");
    expect(findFirst).toHaveBeenCalledTimes(1);
    // Under the 1 s reporting threshold: telemetry in the body, no log line.
    expect(warn).not.toHaveBeenCalled();
  });

  it("logs a stall over the reporting threshold as a cold-instance stall, not a DB failure", async () => {
    blockLoopSoon(1_050);

    const body = await (await GET(request())).json();

    expect(body.platform.eventLoopStallMs).toBeGreaterThan(1_000);
    expect(body.database).toBe("connected");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe("Cold-instance event-loop stall");
    expect(warn.mock.calls[0][1].extra.eventLoopStallMs).toBe(
      body.platform.eventLoopStallMs,
    );
  });

  it("answers 503, uncached, when the database really fails, and says why", async () => {
    findFirst.mockRejectedValue(new Error("connection refused"));

    const res = await GET(request());
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body.status).toBe("degraded");
    expect(body.database).toBe("unreachable");
    expect(body.platform.databaseProbeRetried).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe("DB health probe failed");
    expect(warn.mock.calls[0][1].extra).toMatchObject({
      message: "connection refused",
      timedOut: false,
      retried: false,
    });
  });

  // #1822 Q-7 — a Redis quota failure (`UpstashError: ERR max requests limit
  // exceeded`) used to be invisible in this body; it must degrade the
  // overall status and name the error class, with no message/secret leak.
  describe("redis probe (#1822 Q-7)", () => {
    it("reports ok and leaves status alone when Redis is healthy", async () => {
      mockIsMockRedis.mockReturnValue(false);
      mockRedisGet.mockResolvedValue(null);

      const body = await (await GET(request())).json();

      expect(body.redis).toEqual({ status: "ok" });
      expect(body.status).toBe("healthy");
    });

    it("answers 200 degraded with the error class on a Redis failure (jobs and the edge fall back)", async () => {
      mockIsMockRedis.mockReturnValue(false);
      mockRedisGet.mockRejectedValueOnce(
        Object.assign(new Error("ERR max requests limit exceeded"), {
          name: "UpstashError",
        }),
      );

      const res = await GET(request());
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.status).toBe("degraded");
      expect(body.redis).toEqual({
        status: "degraded",
        reason: "QUOTA_EXCEEDED",
      });
    });

    it("answers 200 degraded promptly when a Redis read stalls and the database is up", async () => {
      mockIsMockRedis.mockReturnValue(false);
      mockRedisGet.mockReturnValue(new Promise(() => {}));
      const started = Date.now();

      const res = await GET(request());
      const body = await res.json();

      expect(Date.now() - started).toBeLessThan(2_500);
      expect(res.status).toBe(200);
      expect(body.redis).toEqual({ status: "degraded", reason: "UNAVAILABLE" });
    });

    it("answers 503 promptly when a Redis read stalls and the database is down", async () => {
      mockIsMockRedis.mockReturnValue(false);
      mockRedisGet.mockReturnValue(new Promise(() => {}));
      findFirst.mockRejectedValue(new Error("connection refused"));
      const started = Date.now();

      const res = await GET(request());

      expect(Date.now() - started).toBeLessThan(2_500);
      expect(res.status).toBe(503);
    });

    it("reports degraded when the GET succeeds but the breaker is open", async () => {
      mockIsMockRedis.mockReturnValue(false);
      mockRedisGet.mockResolvedValue(null);
      (isRedisCircuitOpen as Mock).mockReturnValueOnce(true);

      const body = await (await GET(request())).json();

      expect(body.redis).toEqual({
        status: "degraded",
        reason: "CIRCUIT_OPEN",
      });
      expect(body.status).toBe("degraded");
    });

    it("reports ok without probing Redis at all on mock Redis (no quota cost)", async () => {
      mockIsMockRedis.mockReturnValue(true);

      const body = await (await GET(request())).json();

      expect(body.redis).toEqual({ status: "ok" });
      expect(mockRedisGet).not.toHaveBeenCalled();
    });
  });

  describe("cron freshness probe (Redis + SystemJobExecution fallback)", () => {
    it("uses the fresher SystemJobExecution.startedAt when Redis cron:heartbeat:last is stale", async () => {
      mockIsMockRedis.mockReturnValue(false);
      const staleIso = new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString();
      const freshDate = new Date(Date.now() - 2 * 60 * 1000);
      mockRedisGet.mockImplementation(async (key: string) =>
        key === "cron:heartbeat:last" ? staleIso : null,
      );
      jobFindFirst.mockResolvedValueOnce({ startedAt: freshDate });

      const body = await (await GET(request())).json();

      expect(body.cron).toEqual({
        configured: true,
        lastRunAt: freshDate.toISOString(),
        stale: false,
      });
      expect(body.status).toBe("healthy");
    });

    it("marks cron stale when both Redis and SystemJobExecution are older than the 45-minute threshold", async () => {
      mockIsMockRedis.mockReturnValue(false);
      const staleDate = new Date(Date.now() - 7 * 60 * 60 * 1000);
      mockRedisGet.mockImplementation(async (key: string) =>
        key === "cron:heartbeat:last" ? staleDate.toISOString() : null,
      );
      jobFindFirst.mockResolvedValueOnce({ startedAt: staleDate });

      const body = await (await GET(request())).json();

      expect(body.cron).toEqual({
        configured: true,
        lastRunAt: staleDate.toISOString(),
        stale: true,
      });
    });
  });

  it("drill (d): liveness answers 200 while readiness answers 503 with the database down", async () => {
    findFirst.mockRejectedValue(new Error("connection refused"));

    const readiness = await GET(request());
    const liveness = LIVE();

    expect(readiness.status).toBe(503);
    expect(liveness.status).toBe(200);
  });

  it("degrades instead of throwing when the maintenance read fails", async () => {
    (getMaintenanceState as Mock).mockRejectedValueOnce(
      new Error("column does not exist"),
    );
    const res = await GET(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.status).toBe("degraded");
    expect(body.maintenance.phase).toBe("OFF");
  });
});
