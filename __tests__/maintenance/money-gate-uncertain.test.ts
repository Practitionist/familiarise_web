/**
 * @vitest-environment node
 */

// Invariant: a refund that runs after its commit waits unless the Postgres window reads
// OFF and the Redis mirror is readable and current; jobs keep their Postgres fallback.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as GateModule from "@/lib/maintenance-money-gate";

const mockMget = vi.hoisted(() => vi.fn());
const mockPostgresState = vi.hoisted(() => vi.fn());

vi.mock("../../lib/redis", () => ({
  __esModule: true,
  maintenanceRedis: { mget: (...args: unknown[]) => mockMget(...args) },
}));
vi.mock("../../lib/maintenance", () => ({
  __esModule: true,
  getMaintenanceState: () => mockPostgresState(),
  publishMaintenanceMirror: async () => ({ revision: 0, applied: false }),
}));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));

const { moneyEffectRefusal } = await vi.importActual<typeof GateModule>(
  "../../lib/maintenance-money-gate",
);
const { assertNotInMaintenance } = await vi.importActual<
  typeof import("../../lib/maintenance-cron")
>("../../lib/maintenance-cron");

const OFF_WINDOW = {
  phase: "OFF",
  reason: null,
  estimatedEnd: null,
  bypassSecret: null,
  betterstackIncidentId: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mockPostgresState.mockResolvedValue(OFF_WINDOW);
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("refuses the refund while Redis is down even though Postgres reads OFF, and the jobs still run", async () => {
  mockMget.mockRejectedValue(new Error("upstash unreachable"));

  await expect(
    moneyEffectRefusal("support-removal-overturn"),
  ).resolves.toMatchObject({
    code: "MAINTENANCE_STATE_UNREADABLE",
  });
  await expect(
    assertNotInMaintenance("cleanup-auth-tokens"),
  ).resolves.toBeUndefined();
});

it("refuses the refund while the mirror is behind a recorded intent", async () => {
  mockMget.mockResolvedValue(["OFF", null, "4", "5"]);

  await expect(
    moneyEffectRefusal("support-removal-overturn"),
  ).resolves.toMatchObject({
    code: "MAINTENANCE_STATE_UNREADABLE",
  });
});

it("lets the refund run when the window reads OFF and the mirror is current", async () => {
  mockMget.mockResolvedValue(["OFF", null, "5", "5"]);

  await expect(
    moneyEffectRefusal("support-removal-overturn"),
  ).resolves.toBeNull();
});
