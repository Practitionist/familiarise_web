/**
 * @vitest-environment node
 */

// Invariants: every request awaits the maintenance state, so a booking/money
// write fails closed when it is unreadable, whatever headers it carries; and
// every response middleware handles carries its own Server-Timing.

import { beforeEach, describe, expect, it, vi } from "vitest";
const fresh = vi.hoisted(() => vi.fn());
vi.mock("../../lib/maintenance-edge", async () => ({
  ...(await vi.importActual<typeof import("../../lib/maintenance-edge")>(
    "../../lib/maintenance-edge",
  )),
  getMaintenanceState: () => fresh(),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  getClientIp: () => "203.0.113.1",
  isBypassableIp: () => false,
  ssoDomainCheckLimiter: undefined,
  orgWalletTopUpLimiter: undefined,
  availabilityGridLimiter: undefined,
  availabilityLimiter: undefined,
  newsletterLimiter: undefined,
  eligibilityLimiter: undefined,
  searchLimiter: undefined,
  streamApiLimiter: undefined,
  streamJoinLimiter: undefined,
  sessionMgmtLimiter: undefined,
  inviteAcceptIpLimiter: undefined,
  mobileApiIpLimiter: undefined,
}));

const captureThrottled = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: (...args: unknown[]) => captureThrottled(...args),
}));
const flush = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@sentry/core", async () => ({
  ...(await vi.importActual<typeof import("@sentry/core")>("@sentry/core")),
  flush: () => flush(),
}));

import { NextRequest } from "next/server";
import { middleware } from "../../middleware";

const OFF = {
  phase: "OFF",
  reason: null,
  estimatedEnd: null,
  bypassSecret: null,
};

it("answers 503 to a checkout write when the state is unreadable, RSC header or not", async () => {
  fresh.mockResolvedValue({ ...OFF, unreadable: true });

  const request = new NextRequest("http://localhost/api/checkout", {
    method: "POST",
    headers: { RSC: "1" },
  });
  const res = await middleware(request);

  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBe("30");
  expect(fresh).toHaveBeenCalledTimes(1);
});

describe("drill (c): the maintenance mirror is unreadable with no last good state", () => {
  beforeEach(() => fresh.mockResolvedValue({ ...OFF, unreadable: true }));

  it("blocks a money write with 503 MAINTENANCE_STATE_UNREADABLE", async () => {
    const res = await middleware(
      new NextRequest("http://localhost/api/checkout", { method: "POST" }),
    );

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("MAINTENANCE_STATE_UNREADABLE");
  });

  it("alerts once per 15 minutes when it refuses, naming why, and sends the alert", async () => {
    captureThrottled.mockReset().mockReturnValueOnce(true);
    flush.mockClear();
    fresh.mockResolvedValue({
      ...OFF,
      unreadable: true,
      unreadableCause: "absent",
    });
    const checkout = () =>
      middleware(
        new NextRequest("http://localhost/api/checkout", { method: "POST" }),
      );
    await checkout();
    await checkout();
    await middleware(new NextRequest("http://localhost/explore"));
    await new Promise((resolve) => setImmediate(resolve));

    expect(captureThrottled).toHaveBeenCalledTimes(2);
    const [key, error, opts, intervalMs] = captureThrottled.mock.calls[0];
    expect(key).toBe("maintenance-edge:fail-closed");
    expect(String(error)).toContain("absent");
    expect(opts).toMatchObject({ subsystem: "maintenance", expected: false });
    expect(intervalMs).toBe(15 * 60_000);
    // Only the call that reported has anything to flush.
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("lets a non-money write through to its route", async () => {
    const res = await middleware(
      new NextRequest("http://localhost/api/user/profile", {
        method: "PATCH",
        headers: { cookie: "better-auth.session_token=signed-in" },
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});

it("lets a cleanup twin reach its route when a stale OFFLINE is unreadable, so Postgres decides", async () => {
  fresh.mockResolvedValue({ ...OFF, phase: "OFFLINE", unreadable: true });

  const res = await middleware(
    new NextRequest("http://localhost/api/cleanup/release-earnings", {
      method: "POST",
    }),
  );

  expect(res.status).toBe(200);
  expect(res.headers.get("x-middleware-next")).toBe("1");
});

it("still holds a cleanup twin at the edge when OFFLINE is readable", async () => {
  fresh.mockResolvedValue({ ...OFF, phase: "OFFLINE" });

  const res = await middleware(
    new NextRequest("http://localhost/api/cleanup/release-earnings", {
      method: "POST",
    }),
  );

  expect(res.status).toBe(503);
});

it("answers the liveness probe without reading the maintenance state", async () => {
  fresh.mockClear();

  const res = await middleware(
    new NextRequest("http://localhost/api/health/live"),
  );

  expect(res.headers.get("x-middleware-next")).toBe("1");
  expect(fresh).not.toHaveBeenCalled();
});

it("refuses an anonymous notify-me write before it reaches the route", async () => {
  fresh.mockResolvedValue(OFF);
  const request = new NextRequest(
    "http://localhost/api/scheduling/event-waitlist",
    { method: "POST" },
  );
  const res = await middleware(request);

  expect(res.status).toBe(401);
});

describe("Server-Timing", () => {
  const TIMING =
    /^mw-maintenance;dur=\d+\.\d, mw-total;dur=\d+\.\d, mw-isolate;desc=(cold|warm)$/;

  it("stamps a cold isolate on the first request and warm after", async () => {
    fresh.mockResolvedValue(OFF);
    let freshMiddleware: typeof middleware = middleware;
    vi.resetModules();
    await (async () => {
      freshMiddleware = (
        await vi.importActual<typeof import("../../middleware")>(
          "../../middleware",
        )
      ).middleware;
    })();

    const first = await freshMiddleware(new NextRequest("http://localhost/"));
    const second = await freshMiddleware(
      new NextRequest("http://localhost/about"),
    );

    expect(first.headers.get("Server-Timing")).toMatch(TIMING);
    expect(first.headers.get("Server-Timing")).toContain("desc=cold");
    expect(second.headers.get("Server-Timing")).toContain("desc=warm");
  });

  it("times a slow maintenance read", async () => {
    fresh.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(OFF), 30)),
    );

    const res = await middleware(new NextRequest("http://localhost/"));
    const header = res.headers.get("Server-Timing") ?? "";
    const maintenanceMs = Number(
      /mw-maintenance;dur=([\d.]+)/.exec(header)?.[1],
    );
    const totalMs = Number(/mw-total;dur=([\d.]+)/.exec(header)?.[1]);

    expect(maintenanceMs).toBeGreaterThanOrEqual(25);
    expect(totalMs).toBeGreaterThanOrEqual(maintenanceMs);
  });

  it("stamps the maintenance response itself", async () => {
    fresh.mockResolvedValue({ ...OFF, phase: "OFFLINE" });

    const res = await middleware(new NextRequest("http://localhost/explore"));

    expect(res.headers.get("Server-Timing")).toMatch(TIMING);
  });

  it("leaves static assets untouched", async () => {
    const res = await middleware(
      new NextRequest("http://localhost/_next/static/chunk.js"),
    );

    expect(res.headers.get("Server-Timing")).toBeNull();
  });
});

describe("the standalone sale at the edge, by phase", () => {
  const purchase = () =>
    new NextRequest("http://localhost/api/digital-products/prod_1/purchase", {
      method: "POST",
      headers: { cookie: "better-auth.session_token=signed-in" },
    });
  const verify = () =>
    new NextRequest(
      "http://localhost/api/digital-products/purchases/pur_1/verify",
      {
        method: "POST",
        headers: { cookie: "better-auth.session_token=signed-in" },
      },
    );

  it.each([
    ["DEGRADED", { ...OFF, phase: "DEGRADED" }],
    ["OFFLINE", { ...OFF, phase: "OFFLINE" }],
    ["unreadable", { ...OFF, unreadable: true }],
  ])(
    "refuses the purchase and its verify with 503 when %s",
    async (_, state) => {
      fresh.mockResolvedValue(state);

      expect((await middleware(purchase())).status).toBe(503);
      expect((await middleware(verify())).status).toBe(503);
    },
  );

  it("lets both through when the phase is OFF", async () => {
    fresh.mockResolvedValue(OFF);

    expect(
      (await middleware(purchase())).headers.get("x-middleware-next"),
    ).toBe("1");
    expect((await middleware(verify())).headers.get("x-middleware-next")).toBe(
      "1",
    );
  });
});

describe("session outcomes and incident rebooking at the edge", () => {
  const post = (path: string) =>
    new NextRequest(`http://localhost${path}`, {
      method: "POST",
      headers: { cookie: "better-auth.session_token=signed-in" },
    });
  const paths = [
    "/api/admin/sessions/occ_1/confirm",
    "/api/admin/sessions/occ_1/outcome",
    "/api/incidents/remedies/rem_1/rebook",
  ];

  it.each([
    ["DEGRADED", { ...OFF, phase: "DEGRADED" }],
    ["unreadable", { ...OFF, unreadable: true }],
  ])("refuses each with 503 when %s", async (_, state) => {
    fresh.mockResolvedValue(state);
    for (const path of paths) {
      expect((await middleware(post(path))).status).toBe(503);
    }
  });
});

describe("the fleet-switch control during OFFLINE", () => {
  const FLEET = "http://localhost/api/admin/system-jobs/fleet-switch";
  beforeEach(() => fresh.mockResolvedValue({ ...OFF, phase: "OFFLINE" }));

  it("reaches its route, which still checks the ADMIN surface and production", async () => {
    const res = await middleware(
      new NextRequest(FLEET, {
        method: "POST",
        headers: { cookie: "better-auth.session_token=signed-in" },
      }),
    );

    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("still refuses a caller with no session", async () => {
    const res = await middleware(new NextRequest(FLEET, { method: "POST" }));

    expect(res.status).toBe(401);
  });

  it("exempts that exact path only", async () => {
    for (const path of [
      "/api/admin/system-jobs/run",
      "/api/admin/system-jobs/fleet-switch/extra",
      "/api/admin/system-jobs/fleet-switches",
    ]) {
      const res = await middleware(
        new NextRequest(`http://localhost${path}`, {
          method: "POST",
          headers: { cookie: "better-auth.session_token=signed-in" },
        }),
      );
      expect(res.status).toBe(503);
    }
  });
});
