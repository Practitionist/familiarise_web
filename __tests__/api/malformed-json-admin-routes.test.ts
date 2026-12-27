/**
 * @vitest-environment node
 */

/** The admin and compliance writes read their body through readJsonBody: junk is 400 MALFORMED_JSON. */
import { expect, it, vi } from "vitest";
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: { user: { id: "u-op", role: "ADMIN" } },
    };
  }),
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: { id: "u-1", role: "LEARNER" } },
    };
  }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  spamLimiter: {},
}));
// The maintenance door writes only on the production deploy; this checks the body read after it.
vi.mock("@/lib/production-state", () => ({
  mayWriteProductionState: () => true,
}));
vi.mock("@/lib/cron/with-cron-lock", () => {
  class CronLockHeldError extends Error {}
  class CronLockUnavailableError extends Error {}
  return {
    CronLockHeldError,
    CronLockUnavailableError,
    withCronLock: async (
      _key: string,
      _opts: unknown,
      run: () => Promise<unknown>,
    ) => run(),
  };
});
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/redis", () => ({ __esModule: true, default: {}, redis: {} }));
vi.mock("@/lib/betterstack", () => ({
  createIncident: vi.fn(),
  resolveIncident: vi.fn(),
}));

import { NextRequest } from "next/server";
import { POST as reportBreach } from "@/app/api/admin/data-breaches/route";
import { POST as fileGrievance } from "@/app/api/compliance/grievances/route";
import {
  PATCH as updateMaintenance,
  POST as startMaintenance,
} from "@/app/api/admin/maintenance/route";

const junk = (path: string, method: string) =>
  new NextRequest(`http://x${path}`, { method, body: "{not json" });

it.each([
  [
    "POST /api/admin/data-breaches",
    () => reportBreach(junk("/api/admin/data-breaches", "POST")),
  ],
  [
    "POST /api/compliance/grievances",
    () => fileGrievance(junk("/api/compliance/grievances", "POST")),
  ],
  [
    "POST /api/admin/maintenance",
    () => startMaintenance(junk("/api/admin/maintenance", "POST")),
  ],
  [
    "PATCH /api/admin/maintenance",
    () => updateMaintenance(junk("/api/admin/maintenance", "PATCH")),
  ],
])("%s answers 400 MALFORMED_JSON", async (_route, call) => {
  const res = await call();
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe("MALFORMED_JSON");
});

it("a data-breach body that parses but is invalid keeps its own 400", async () => {
  const res = await reportBreach(
    new NextRequest("http://x/api/admin/data-breaches", {
      method: "POST",
      body: JSON.stringify({ rootCause: 3 }),
    }),
  );
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("Invalid body");
});
