/**
 * @jest-environment node
 */

/**
 * The HTTP twins of the cron jobs live under `app/api/cleanup/**` and share the
 * job cores, but they run inside the Next server, where `abortIfMaintenance`'s
 * `process.exit(0)` would take the whole instance down with the request. They
 * call `assertNotInMaintenance` instead, which must apply exactly the same
 * phase rule and surface it as a 503-carrying error.
 *
 * These cases pin that rule: OFFLINE stops every job, DEGRADED stops only the
 * jobs on FINANCIAL_JOB_NAMES. When Redis cannot answer, the Postgres window it
 * mirrors decides; only when both fail is the state unreadable and mutation refused.
 */

const mockGet = jest.fn();
const mockPostgresState = jest.fn();

// #1822 Q-5 — readMaintenancePhase now reads through the shared node client
// in lib/redis.ts instead of minting its own `new Redis(...)` per call.
jest.mock("../../lib/redis", () => ({
  __esModule: true,
  // A closure, not a direct reference: `jest.mock` factories run at require
  // time, which (via import hoisting) is before the `const mockGet = jest.fn()`
  // below has executed. Wrapping the call defers dereferencing `mockGet` until
  // `.get()` is actually invoked, by which point it is initialised.
  default: { get: (...args: unknown[]) => mockGet(...args) },
}));
jest.mock("@sentry/nextjs", () => ({
  captureException: jest.fn(),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../../lib/maintenance", () => ({
  __esModule: true,
  getMaintenanceState: () => mockPostgresState(),
}));
jest.mock("../../lib/observability/job-sentry", () => ({
  flushJobSentry: jest.fn(),
  runJob: jest.fn(),
}));

import {
  assertNotInMaintenance,
  MaintenanceActiveError,
  MaintenanceUnavailableError,
  FINANCIAL_JOB_NAMES,
  resetMaintenancePhaseCacheForTesting,
} from "../../lib/maintenance-cron";

const FINANCIAL_JOB = "process-payouts";
const PLAIN_JOB = "cleanup-auth-tokens";

describe("assertNotInMaintenance", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // #1822 Q-5 — the phase is now cached for up to 60s at module scope;
    // without a reset, a later test would silently reuse an earlier test's
    // cached phase instead of calling the mock.
    resetMaintenancePhaseCacheForTesting();
    process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "token";
  });

  it("uses names that really are (and are not) on the financial list", () => {
    // Guards the fixtures: a rename would otherwise silently turn the DEGRADED
    // cases below into two copies of the same assertion.
    expect(FINANCIAL_JOB_NAMES.has(FINANCIAL_JOB)).toBe(true);
    expect(FINANCIAL_JOB_NAMES.has(PLAIN_JOB)).toBe(false);
  });

  it("throws a 503 error for every job when the phase is OFFLINE", async () => {
    mockGet.mockResolvedValue("OFFLINE");

    for (const job of [FINANCIAL_JOB, PLAIN_JOB]) {
      const error = await assertNotInMaintenance(job).catch((e) => e);
      expect(error).toBeInstanceOf(MaintenanceActiveError);
      expect(error.httpStatus).toBe(503);
      expect(error.phase).toBe("OFFLINE");
      expect(error.jobName).toBe(job);
    }
  });

  it("throws for a financial job when the phase is DEGRADED", async () => {
    mockGet.mockResolvedValue("DEGRADED");

    const error = await assertNotInMaintenance(FINANCIAL_JOB).catch((e) => e);
    expect(error).toBeInstanceOf(MaintenanceActiveError);
    expect(error.phase).toBe("DEGRADED");
    expect(error.httpStatus).toBe(503);
  });

  it("lets a non-financial job through when the phase is DEGRADED", async () => {
    mockGet.mockResolvedValue("DEGRADED");

    await expect(assertNotInMaintenance(PLAIN_JOB)).resolves.toBeUndefined();
  });

  it("lets every job through when maintenance is off", async () => {
    for (const phase of ["OFF"]) {
      mockGet.mockResolvedValue(phase);
      await expect(
        assertNotInMaintenance(FINANCIAL_JOB),
      ).resolves.toBeUndefined();
      await expect(assertNotInMaintenance(PLAIN_JOB)).resolves.toBeUndefined();
    }
  });

  describe("drill (a): the Redis mirror is down, Postgres decides", () => {
    beforeEach(() => {
      mockGet.mockRejectedValue(new Error("upstash unreachable"));
    });

    it("runs every job when Postgres has no active window (OFF)", async () => {
      mockPostgresState.mockResolvedValue({ phase: "OFF" });

      await expect(
        assertNotInMaintenance(FINANCIAL_JOB),
      ).resolves.toBeUndefined();
      await expect(assertNotInMaintenance(PLAIN_JOB)).resolves.toBeUndefined();
    });

    it("refuses a financial job and runs a non-financial one when Postgres says DEGRADED", async () => {
      mockPostgresState.mockResolvedValue({ phase: "DEGRADED" });

      const error = await assertNotInMaintenance(FINANCIAL_JOB).catch((e) => e);
      expect(error).toBeInstanceOf(MaintenanceActiveError);
      expect(error.phase).toBe("DEGRADED");
      await expect(assertNotInMaintenance(PLAIN_JOB)).resolves.toBeUndefined();
    });

    it("refuses every job when Postgres says OFFLINE", async () => {
      mockPostgresState.mockResolvedValue({ phase: "OFFLINE" });

      for (const job of [FINANCIAL_JOB, PLAIN_JOB]) {
        const error = await assertNotInMaintenance(job).catch((e) => e);
        expect(error).toBeInstanceOf(MaintenanceActiveError);
        expect(error.phase).toBe("OFFLINE");
      }
    });
  });

  it("falls back to Postgres when a Redis read stalls past its one-second budget", async () => {
    jest.useFakeTimers();
    try {
      mockGet.mockReturnValue(new Promise(() => {}));
      mockPostgresState.mockResolvedValue({ phase: "OFF" });

      const admitted = assertNotInMaintenance(PLAIN_JOB);
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(admitted).resolves.toBeUndefined();
      expect(mockPostgresState).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("falls back to Postgres when the Redis key is absent", async () => {
    mockGet.mockResolvedValue(null);
    mockPostgresState.mockResolvedValue({ phase: "OFF" });

    await expect(
      assertNotInMaintenance(FINANCIAL_JOB),
    ).resolves.toBeUndefined();
    expect(mockPostgresState).toHaveBeenCalledTimes(1);
  });

  it("drill (b): refuses with a 503 when Postgres is unreadable too", async () => {
    mockGet.mockRejectedValue(new Error("upstash unreachable"));
    mockPostgresState.mockRejectedValue(new Error("connection refused"));

    const error = await assertNotInMaintenance(PLAIN_JOB).catch((e) => e);
    expect(error).toBeInstanceOf(MaintenanceUnavailableError);
    expect(error.httpStatus).toBe(503);
  });

  it("never reads Postgres when Redis answers", async () => {
    mockGet.mockResolvedValue("OFF");

    await assertNotInMaintenance(FINANCIAL_JOB);

    expect(mockPostgresState).not.toHaveBeenCalled();
  });

  it("shares one Redis read across two jobs within the 60s phase cache window", async () => {
    mockGet.mockResolvedValue("OFF");

    await assertNotInMaintenance(FINANCIAL_JOB);
    await assertNotInMaintenance(PLAIN_JOB);

    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("caches a Postgres fallback for 5s only, then tries Redis again", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    mockGet.mockRejectedValueOnce(new Error("upstash unreachable"));
    mockPostgresState.mockResolvedValue({ phase: "DEGRADED" });

    await expect(assertNotInMaintenance(FINANCIAL_JOB)).rejects.toBeInstanceOf(
      MaintenanceActiveError,
    );
    now.mockReturnValue(1_004_000);
    await expect(assertNotInMaintenance(FINANCIAL_JOB)).rejects.toBeInstanceOf(
      MaintenanceActiveError,
    );
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockPostgresState).toHaveBeenCalledTimes(1);

    mockGet.mockResolvedValue("OFF");
    now.mockReturnValue(1_006_000);
    await expect(
      assertNotInMaintenance(FINANCIAL_JOB),
    ).resolves.toBeUndefined();
    expect(mockGet).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  // Owner decision (#1822): a failed read is cached 5s, not the 60s success window.
  it("shares a failed read within 5s and re-reads Redis 6s later", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    mockGet.mockRejectedValue(new Error("upstash unreachable"));
    mockPostgresState.mockRejectedValue(new Error("connection refused"));

    await expect(assertNotInMaintenance(FINANCIAL_JOB)).rejects.toBeInstanceOf(
      MaintenanceUnavailableError,
    );
    now.mockReturnValue(1_004_000);
    await expect(assertNotInMaintenance(PLAIN_JOB)).rejects.toBeInstanceOf(
      MaintenanceUnavailableError,
    );
    expect(mockGet).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_010_000);
    await expect(assertNotInMaintenance(FINANCIAL_JOB)).rejects.toBeInstanceOf(
      MaintenanceUnavailableError,
    );
    expect(mockGet).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });
});
