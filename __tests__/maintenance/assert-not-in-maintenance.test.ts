/**
 * @vitest-environment node
 */

/**
 * The HTTP twins of the cron jobs live under `app/api/cleanup/**` and share the
 * job cores. They run inside the Next server, so they call
 * `assertNotInMaintenance`, which surfaces the phase rule as a 503-carrying
 * error instead of ending the process.
 *
 * These cases pin that rule: OFFLINE stops every job, DEGRADED stops only the
 * jobs on FINANCIAL_JOB_NAMES. The Postgres window decides; the Redis mirror
 * answers only when Postgres cannot, and only when both fail is mutation refused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockMget = vi.hoisted(() => vi.fn());
const mockPostgresState = vi.hoisted(() => vi.fn());
const mockPublishMirror = vi.hoisted(() => vi.fn());

// Closures, not direct references: `vi.mock` factories run before the consts above initialise.
vi.mock("../../lib/redis", () => ({
  __esModule: true,
  maintenanceRedis: { mget: (...args: unknown[]) => mockMget(...args) },
}));
vi.mock("../../lib/maintenance", () => ({
  __esModule: true,
  getMaintenanceState: () => mockPostgresState(),
  publishMaintenanceMirror: () => mockPublishMirror(),
}));
const mockCapture = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: (...args: unknown[]) => mockCapture(...args),
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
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

const NO_CONFIG = {
  reason: null,
  estimatedEnd: null,
  bypassSecret: null,
  betterstackIncidentId: null,
};

// The window, and a Redis mirror that says the same.
function windowSays(phase: string): void {
  mockPostgresState.mockResolvedValue({ phase, ...NO_CONFIG });
  mockMget.mockResolvedValue([phase, JSON.stringify(NO_CONFIG)]);
}

describe("assertNotInMaintenance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The phase is cached at module scope; reset so each case reads its own mocks.
    resetMaintenancePhaseCacheForTesting();
    mockPublishMirror.mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses names that really are (and are not) on the financial list", () => {
    // Guards the fixtures: a rename would otherwise silently turn the DEGRADED
    // cases below into two copies of the same assertion.
    expect(FINANCIAL_JOB_NAMES.has(FINANCIAL_JOB)).toBe(true);
    expect(FINANCIAL_JOB_NAMES.has(PLAIN_JOB)).toBe(false);
  });

  it("throws a 503 error for every job when the phase is OFFLINE", async () => {
    windowSays("OFFLINE");

    for (const job of [FINANCIAL_JOB, PLAIN_JOB]) {
      const error = await assertNotInMaintenance(job).catch((e) => e);
      expect(error).toBeInstanceOf(MaintenanceActiveError);
      expect(error.httpStatus).toBe(503);
      expect(error.phase).toBe("OFFLINE");
      expect(error.jobName).toBe(job);
    }
  });

  it("throws for a financial job and lets a plain one through when the phase is DEGRADED", async () => {
    windowSays("DEGRADED");

    const error = await assertNotInMaintenance(FINANCIAL_JOB).catch((e) => e);
    expect(error).toBeInstanceOf(MaintenanceActiveError);
    expect(error.phase).toBe("DEGRADED");
    expect(error.httpStatus).toBe(503);
    await expect(assertNotInMaintenance(PLAIN_JOB)).resolves.toBeUndefined();
  });

  it("lets every job through when maintenance is off", async () => {
    windowSays("OFF");

    await expect(
      assertNotInMaintenance(FINANCIAL_JOB),
    ).resolves.toBeUndefined();
    await expect(assertNotInMaintenance(PLAIN_JOB)).resolves.toBeUndefined();
  });

  it("a money job that may run logs the money switches it sees; a plain job and a held one log none", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const moneyLines = () =>
      log.mock.calls.filter(([line]) => String(line).includes("money flags"));
    windowSays("OFF");

    await assertNotInMaintenance(FINANCIAL_JOB);
    expect(moneyLines()).toEqual([
      [
        expect.stringMatching(
          /^\[process-payouts\] money flags: ENABLE_LIVE_PAYOUTS=/,
        ),
      ],
    ]);

    log.mockClear();
    await assertNotInMaintenance(PLAIN_JOB);
    resetMaintenancePhaseCacheForTesting();
    windowSays("DEGRADED");
    await assertNotInMaintenance(FINANCIAL_JOB).catch(() => undefined);
    expect(moneyLines()).toEqual([]);
  });

  it("follows the Postgres window over a Redis mirror that disagrees, and rewrites the mirror", async () => {
    mockPostgresState.mockResolvedValue({ phase: "OFFLINE" });
    mockMget.mockResolvedValue(["OFF", null]);

    const error = await assertNotInMaintenance(PLAIN_JOB).catch((e) => e);
    expect(error).toBeInstanceOf(MaintenanceActiveError);
    expect(error.phase).toBe("OFFLINE");
    expect(mockPublishMirror).toHaveBeenCalledTimes(1);
  });

  it("leaves a matching mirror alone", async () => {
    windowSays("DEGRADED");

    await assertNotInMaintenance(PLAIN_JOB);
    expect(mockPublishMirror).not.toHaveBeenCalled();
  });

  it("leaves the mirror alone when the window gains its incident id after the commit", async () => {
    windowSays("OFFLINE");
    mockPostgresState.mockResolvedValue({
      phase: "OFFLINE",
      ...NO_CONFIG,
      betterstackIncidentId: "incident-1",
    });

    await assertNotInMaintenance(PLAIN_JOB).catch(() => undefined);
    expect(mockPublishMirror).not.toHaveBeenCalled();
  });

  it("drill (a): the Redis mirror is down, Postgres decides", async () => {
    mockMget.mockRejectedValue(new Error("upstash unreachable"));
    mockPostgresState.mockResolvedValue({ phase: "DEGRADED" });

    const error = await assertNotInMaintenance(FINANCIAL_JOB).catch((e) => e);
    expect(error).toBeInstanceOf(MaintenanceActiveError);
    expect(error.phase).toBe("DEGRADED");
    await expect(assertNotInMaintenance(PLAIN_JOB)).resolves.toBeUndefined();
  });

  it("answers from Postgres when the Redis read is aborted at its one-second deadline", async () => {
    mockMget.mockRejectedValue(
      Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      }),
    );
    mockPostgresState.mockResolvedValue({ phase: "OFFLINE" });

    const error = await assertNotInMaintenance(PLAIN_JOB).catch((e) => e);
    expect(error).toBeInstanceOf(MaintenanceActiveError);
    expect(error.phase).toBe("OFFLINE");
  });

  it("uses the Redis phase when Postgres is unreadable", async () => {
    mockPostgresState.mockRejectedValue(new Error("connection refused"));
    mockMget.mockResolvedValue(["OFFLINE", null]);

    const error = await assertNotInMaintenance(PLAIN_JOB).catch((e) => e);
    expect(error).toBeInstanceOf(MaintenanceActiveError);
    expect(error.phase).toBe("OFFLINE");
  });

  it("refuses when Postgres is unreadable and the mirror is behind its recorded intent", async () => {
    mockPostgresState.mockRejectedValue(new Error("connection refused"));
    mockMget.mockResolvedValue(["OFF", null, "4", "5"]);

    await expect(assertNotInMaintenance(FINANCIAL_JOB)).rejects.toBeInstanceOf(
      MaintenanceUnavailableError,
    );
  });

  it("reports a mirror its repair cannot catch up to the recorded intent", async () => {
    mockPostgresState.mockResolvedValue({ phase: "OFF", ...NO_CONFIG });
    mockMget.mockResolvedValue(["OFF", null, "4", "5"]);
    mockPublishMirror.mockResolvedValue({
      phase: "OFF",
      revision: 4,
      applied: true,
      current: false,
    });

    await assertNotInMaintenance(PLAIN_JOB);
    expect(mockCapture).toHaveBeenCalledWith(
      "maintenance-cron:mirror-behind-intent",
      expect.any(Error),
      expect.objectContaining({ subsystem: "maintenance" }),
    );
  });

  it("drill (b): refuses with a 503 when Postgres and Redis are both unreadable", async () => {
    mockMget.mockRejectedValue(new Error("upstash unreachable"));
    mockPostgresState.mockRejectedValue(new Error("connection refused"));

    const error = await assertNotInMaintenance(PLAIN_JOB).catch((e) => e);
    expect(error).toBeInstanceOf(MaintenanceUnavailableError);
    expect(error.httpStatus).toBe(503);
  });

  it("refuses when Postgres is unreadable and the mirror holds no phase", async () => {
    mockPostgresState.mockRejectedValue(new Error("connection refused"));
    mockMget.mockResolvedValue([null, null]);

    await expect(assertNotInMaintenance(FINANCIAL_JOB)).rejects.toBeInstanceOf(
      MaintenanceUnavailableError,
    );
  });

  it("shares one window read within the 15s cache period and reads again after it", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    windowSays("OFF");

    await assertNotInMaintenance(FINANCIAL_JOB);
    now.mockReturnValue(1_014_999);
    await assertNotInMaintenance(PLAIN_JOB);
    expect(mockPostgresState).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_015_000);
    await assertNotInMaintenance(PLAIN_JOB);
    expect(mockPostgresState).toHaveBeenCalledTimes(2);
  });

  // A failed read is cached 5s, not the 15s success period.
  it("shares a failed read within 5s and reads again 6s later", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    mockMget.mockRejectedValue(new Error("upstash unreachable"));
    mockPostgresState.mockRejectedValue(new Error("connection refused"));

    await expect(assertNotInMaintenance(FINANCIAL_JOB)).rejects.toBeInstanceOf(
      MaintenanceUnavailableError,
    );
    now.mockReturnValue(1_004_000);
    await expect(assertNotInMaintenance(PLAIN_JOB)).rejects.toBeInstanceOf(
      MaintenanceUnavailableError,
    );
    expect(mockPostgresState).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_010_000);
    await expect(assertNotInMaintenance(FINANCIAL_JOB)).rejects.toBeInstanceOf(
      MaintenanceUnavailableError,
    );
    expect(mockPostgresState).toHaveBeenCalledTimes(2);
  });
});
