/**
 * @vitest-environment node
 */

/**
 * A fresh instance's first Redis mirror read can time out while the connection is still being set up.
 * The job reader makes one more attempt before it reports, so a cold start is not an error event,
 * and a mirror that stays unreadable is still reported once.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockMget = vi.hoisted(() => vi.fn());
const mockPostgresState = vi.hoisted(() => vi.fn());
const mockCapture = vi.hoisted(() => vi.fn());

vi.mock("../../lib/redis", () => ({
  __esModule: true,
  maintenanceRedis: { mget: (...args: unknown[]) => mockMget(...args) },
}));
vi.mock("../../lib/maintenance", () => ({
  __esModule: true,
  getMaintenanceState: () => mockPostgresState(),
  publishMaintenanceMirror: vi.fn(),
}));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: (...args: unknown[]) => mockCapture(...args),
}));

import {
  readMaintenancePhase,
  resetMaintenancePhaseCacheForTesting,
} from "../../lib/maintenance-cron";

const timeout = () =>
  new DOMException("The operation was aborted due to timeout", "TimeoutError");

describe("the maintenance mirror read on a cold instance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMaintenancePhaseCacheForTesting();
    mockPostgresState.mockResolvedValue({
      phase: "OFF",
      reason: null,
      estimatedEnd: null,
      bypassSecret: null,
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("answers from a second attempt after one timeout, without a report", async () => {
    mockMget
      .mockRejectedValueOnce(timeout())
      .mockResolvedValueOnce(["OFF", null, "1", "1"]);

    await expect(
      readMaintenancePhase("job", { requireCurrentMirror: true }),
    ).resolves.toBe("OFF");
    expect(mockMget).toHaveBeenCalledTimes(2);
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("reports once, and stays on the window, when both attempts time out", async () => {
    mockMget.mockRejectedValue(timeout());

    await expect(readMaintenancePhase("job")).resolves.toBe("OFF");
    expect(mockMget).toHaveBeenCalledTimes(2);
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });
});
