/**
 * @jest-environment node
 */

// The fleet-switch control: an ADMIN reads and sets ops:active_cron_platform
// with a reason, only on production, and every attempted set leaves one audit row.

jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));

const mockViewer: { role: "ADMIN" | "STAFF" } = { role: "ADMIN" };
const mockGate = jest.fn();
jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async (surface: string) => {
    mockGate(surface);
    return mockViewer.role === "ADMIN"
      ? { session: { user: { id: "admin-1", role: "ADMIN" } } }
      : {
          error: jest
            .requireActual<typeof import("next/server")>("next/server")
            .NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
        };
  },
}));

const mockAuditCreate = jest.fn(async (_args: unknown) => ({ id: "ops-1" }));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    opsActionLog: { create: (args: unknown) => mockAuditCreate(args) },
  },
}));

const mockProduction = jest.fn(() => true);
jest.mock("../../lib/production-state", () => ({
  mayWriteProductionState: () => mockProduction(),
}));

import { NextRequest } from "next/server";
import { GET, POST } from "../../app/api/admin/system-jobs/fleet-switch/route";
import redis, { resetRedisForTesting } from "../../lib/redis";

const KEY = "ops:active_cron_platform";
const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/admin/system-jobs/fleet-switch", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  jest.restoreAllMocks();
  mockAuditCreate.mockClear();
  mockGate.mockClear();
  mockViewer.role = "ADMIN";
  mockProduction.mockReturnValue(true);
  resetRedisForTesting();
});

describe("GET", () => {
  it("reads the current value and whether the Netlify ticker runs", async () => {
    await redis.set(KEY, "paused-prelaunch");

    const res = await GET();

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({
      value: "paused-prelaunch",
      netlifyTickerRuns: false,
    });
    expect(mockGate).toHaveBeenCalledWith("systemJobs.manage");
  });

  it("reports an absent key as a running Netlify ticker", async () => {
    expect(await (await GET()).json()).toEqual({
      value: null,
      netlifyTickerRuns: true,
    });
  });

  it("answers 503 when the key cannot be read", async () => {
    jest.spyOn(redis, "get").mockRejectedValueOnce(new Error("upstash down"));

    const res = await GET();

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("FLEET_SWITCH_UNREADABLE");
  });
});

describe("POST", () => {
  it("sets the key and records one audit row with before and after", async () => {
    await redis.set(KEY, "paused-prelaunch");

    const res = await post({ platform: "netlify", reason: "Go-live resume" });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ value: "netlify" });
    expect(await redis.get(KEY)).toBe("netlify");
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
    expect(mockAuditCreate.mock.calls[0][0]).toMatchObject({
      data: {
        actorUserId: "admin-1",
        actorRole: "ADMIN",
        surface: "systemJobs.manage",
        action: "fleet-switch.set",
        targetKind: "FleetSwitch",
        targetId: KEY,
        reason: "Go-live resume",
        before: { value: "paused-prelaunch" },
        after: { value: "netlify", status: "SUCCEEDED" },
      },
    });
  });

  it("refuses a value outside the documented list, or a missing reason, before any write", async () => {
    for (const body of [
      { platform: "vercel", reason: "Move the fleet" },
      { platform: "netlify" },
      { platform: "netlify", reason: "ok" },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
    }
    expect(await redis.get(KEY)).toBeNull();
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });

  it("refuses off production with 409 and writes nothing", async () => {
    mockProduction.mockReturnValue(false);

    const res = await post({ platform: "paused-prelaunch", reason: "Pause" });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("FLEET_SWITCH_PRODUCTION_ONLY");
    expect(await redis.get(KEY)).toBeNull();
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });

  it("refuses a role without the system-jobs surface", async () => {
    mockViewer.role = "STAFF";

    const res = await post({ platform: "netlify", reason: "Resume fleet" });

    expect(res.status).toBe(403);
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });

  it("records a FAILED row and answers 503 when the write fails", async () => {
    jest.spyOn(redis, "set").mockRejectedValueOnce(new Error("upstash down"));

    const res = await post({ platform: "netlify", reason: "Resume fleet" });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("FLEET_SWITCH_UNAVAILABLE");
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
    expect(mockAuditCreate.mock.calls[0][0]).toMatchObject({
      data: { after: { value: "netlify", status: "FAILED" } },
    });
  });
});
