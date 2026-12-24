/**
 * @vitest-environment node
 */

// Liveness checks the process only: it answers 200, uncached, with no
// dependency read, so a database outage never restarts a container.

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get() {
        throw new Error("liveness must not touch the database");
      },
    },
  ),
}));

import { GET } from "../../app/api/health/live/route";
import { isMaintenanceExempt } from "../../lib/maintenance-edge";

it("answers 200 with no-store and reads no dependency", async () => {
  const res = GET();

  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(await res.json()).toEqual({ status: "ok" });
});

it("is exempt from every maintenance phase through the /api/health prefix", () => {
  expect(isMaintenanceExempt("/api/health/live")).toBe(true);
});
