/**
 * @vitest-environment node
 */

// The fleet-switch control: an ADMIN reads and sets ops:active_cron_platform
// with a reason, only on production, and every attempted set leaves one audit row.

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const mockViewer: { role: "ADMIN" | "STAFF" } = vi.hoisted(() => ({
  role: "ADMIN",
}));
const mockGate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async (surface: string) => {
    mockGate(surface);
    return mockViewer.role === "ADMIN"
      ? { session: { user: { id: "admin-1", role: "ADMIN" } } }
      : {
          error: (
            await vi.importActual<typeof import("next/server")>("next/server")
          ).NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
        };
  },
}));

const mockAuditCreate = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return { id: "ops-1" };
  }),
);
const mockAuditSettle = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return { count: 1 };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    opsActionLog: {
      create: (args: unknown) => mockAuditCreate(args),
      updateMany: (args: unknown) => mockAuditSettle(args),
    },
  },
}));

const mockProduction = vi.hoisted(() => vi.fn(() => true));
vi.mock("../../lib/production-state", () => ({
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
  vi.restoreAllMocks();
  mockAuditCreate.mockClear();
  mockAuditSettle.mockClear();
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
    vi.spyOn(redis, "get").mockRejectedValueOnce(new Error("upstash down"));

    const res = await GET();

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("FLEET_SWITCH_UNREADABLE");
  });
});

describe("POST", () => {
  it("records the intent, sets the key, then settles the one audit row as SUCCEEDED", async () => {
    await redis.set(KEY, "paused-prelaunch");

    const res = await post({ platform: "netlify", reason: "Go-live resume" });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ value: "netlify" });
    expect(await redis.get(KEY)).toBe("netlify");
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
    const intent = mockAuditCreate.mock.calls[0][0] as {
      data: { id: string };
    };
    expect(intent).toMatchObject({
      data: {
        actorUserId: "admin-1",
        actorRole: "ADMIN",
        surface: "systemJobs.manage",
        action: "fleet-switch.set",
        targetKind: "FleetSwitch",
        targetId: KEY,
        reason: "Go-live resume",
        before: { value: "paused-prelaunch" },
        after: { value: "netlify", status: "REQUESTED" },
      },
    });
    expect(mockAuditSettle).toHaveBeenCalledWith({
      where: {
        id: intent.data.id,
        after: { path: ["status"], equals: "REQUESTED" },
      },
      data: {
        before: { value: "paused-prelaunch" },
        after: { value: "netlify", status: "SUCCEEDED" },
      },
    });
  });

  it("settles each row with the value its own write replaced when two changes overlap", async () => {
    await redis.set(KEY, "netlify");
    // Both changes read before either writes.
    vi.spyOn(redis, "get").mockResolvedValue("netlify");

    await post({ platform: "paused-prelaunch", reason: "Pause fleet" });
    await post({ platform: "netlify", reason: "Resume fleet" });

    const settled = mockAuditSettle.mock.calls.map(
      ([args]) => (args as { data: unknown }).data,
    );
    expect(settled).toEqual([
      {
        before: { value: "netlify" },
        after: { value: "paused-prelaunch", status: "SUCCEEDED" },
      },
      {
        before: { value: "paused-prelaunch" },
        after: { value: "netlify", status: "SUCCEEDED" },
      },
    ]);
  });

  it("writes nothing and answers 503 when the audit intent cannot be stored", async () => {
    mockAuditCreate.mockRejectedValueOnce(new Error("db down"));

    const res = await post({ platform: "paused-prelaunch", reason: "Pause" });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("FLEET_SWITCH_AUDIT_UNAVAILABLE");
    expect(await redis.get(KEY)).toBeNull();
    expect(mockAuditSettle).not.toHaveBeenCalled();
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

  it("settles the row as FAILED and answers 503 when the write fails", async () => {
    vi.spyOn(redis, "set").mockRejectedValueOnce(new Error("upstash down"));

    const res = await post({ platform: "netlify", reason: "Resume fleet" });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("FLEET_SWITCH_UNAVAILABLE");
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
    expect(mockAuditSettle.mock.calls[0][0]).toMatchObject({
      data: { after: { value: "netlify", status: "FAILED" } },
    });
  });

  it("answers the write's real outcome even when settling the row fails", async () => {
    mockAuditSettle.mockRejectedValueOnce(new Error("db blip"));

    const res = await post({ platform: "netlify", reason: "Resume fleet" });

    expect(res.status).toBe(200);
    expect(await redis.get(KEY)).toBe("netlify");
  });
});
