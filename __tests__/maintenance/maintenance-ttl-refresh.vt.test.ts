/** @vitest-environment node */
import { expect, it, vi } from "vitest";
const findFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    maintenanceWindow: {
      findFirst: (...args: unknown[]) => findFirst(...args),
    },
  },
}));
vi.mock("../../lib/redis", () => ({
  __esModule: true,
  default: { get: vi.fn() },
}));
vi.mock("../../lib/backoffice/ops-action-log", () => ({
  recordOpsAction: vi.fn(),
}));
import { getMaintenanceState } from "../../lib/maintenance";

it("keeps overdue maintenance active until explicitly ended", async () => {
  findFirst.mockResolvedValue({
    phase: "OFFLINE",
    reason: "migration",
    estimatedEnd: new Date("2020-01-01"),
    bypassSecret: "key",
    betterstackIncidentId: null,
  });
  expect((await getMaintenanceState()).phase).toBe("OFFLINE");
});
it("does not represent a database outage as OFF", async () => {
  findFirst.mockRejectedValue(new Error("unreadable"));
  await expect(getMaintenanceState()).rejects.toThrow("unreadable");
});
