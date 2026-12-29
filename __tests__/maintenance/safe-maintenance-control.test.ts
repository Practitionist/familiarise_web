/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));
const getState = vi.hoisted(() => vi.fn());
const setState = vi.hoisted(() => vi.fn());
const drain = vi.hoisted(() => vi.fn());
const unfreeze = vi.hoisted(() => vi.fn());
const recovery = vi.hoisted(() => vi.fn());
const incident = vi.hoisted(() => vi.fn());
const resolveIncident = vi.hoisted(() => vi.fn());
const pause = vi.hoisted(() => vi.fn());
const lock = vi.hoisted(() =>
  vi.fn((_name: string, _options: unknown, run: () => Promise<unknown>) =>
    run(),
  ),
);
const gate = vi.hoisted(() =>
  vi.fn(async function (_surface: string) {
    return {
      session: { user: { id: "admin", role: "ADMIN" } },
    };
  }),
);
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: (surface: string) => gate(surface),
}));
const audit = vi.hoisted(() => vi.fn());
vi.mock("../../lib/backoffice/ops-action-log", () => ({
  opsActorOf: (session: { user: { id: string; role: string } }) => ({
    userId: session.user.id,
    role: session.user.role,
  }),
  recordOpsAction: (...args: unknown[]) => audit(...args),
}));
const history = vi.hoisted(() => vi.fn());
const stampOffline = vi.hoisted(() => vi.fn());
const activeWindow = vi.hoisted(() => vi.fn());
const urgentDisputes = vi.hoisted(() =>
  vi.fn(async (): Promise<unknown[]> => []),
);
vi.mock("../../lib/maintenance", () => ({
  getMaintenanceState: (...args: unknown[]) => getState(...args),
  setMaintenanceState: (...args: unknown[]) => setState(...args),
  MaintenancePublishError: class MaintenancePublishError extends Error {},
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (name: string, options: unknown, run: () => Promise<unknown>) =>
    lock(name, options, run),
  CronLockHeldError: class extends Error {},
  CronLockUnavailableError: class extends Error {},
}));
vi.mock("../../lib/maintenance-edge", () => ({
  signMaintenanceBypassCookie: async () => "signed",
}));
vi.mock("../../lib/betterstack", () => ({
  createIncident: (...args: unknown[]) => incident(...args),
  resolveIncident: (...args: unknown[]) => resolveIncident(...args),
}));
vi.mock("../../lib/prisma", () => {
  const maintenanceWindow = {
    findFirst: (...args: unknown[]) => activeWindow(...args),
    findFirstOrThrow: async () => ({ id: "window", offlineActivatedAt: null }),
    findMany: (...args: unknown[]) => history(...args),
    updateMany: (...args: unknown[]) => stampOffline(...args),
  };
  return {
    __esModule: true,
    default: {
      dispute: { findMany: () => urgentDisputes() },
      maintenanceWindow,
      $transaction: (run: (tx: unknown) => Promise<unknown>) =>
        run({ maintenanceWindow }),
    },
  };
});
vi.mock("../../actions/maintenance/drain-sessions", () => ({
  drainActiveSessions: (...args: unknown[]) => drain(...args),
  unfreezeChannelsAfterMaintenance: (...args: unknown[]) => unfreeze(...args),
}));
vi.mock("../../actions/maintenance/pause-discount-codes", () => ({
  pauseDiscountCodes: (...args: unknown[]) => pause(...args),
}));
vi.mock("../../actions/maintenance/post-recovery", () => ({
  runPostRecovery: (...args: unknown[]) => recovery(...args),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({}));
import {
  GET,
  POST,
  PATCH,
  DELETE,
} from "../../app/api/admin/maintenance/route";
import { MaintenancePublishError } from "../../lib/maintenance";

const request = (body: unknown) =>
  new NextRequest("http://test/api/admin/maintenance", {
    method: "POST",
    body: JSON.stringify(body),
  });
// Maintenance state is production state; other deploys skip the write.
process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";

beforeEach(() => {
  vi.clearAllMocks();
  getState.mockResolvedValue({
    phase: "OFF",
    reason: null,
    estimatedEnd: null,
    bypassSecret: null,
    betterstackIncidentId: null,
  });
  drain.mockResolvedValue({ errors: [] });
  unfreeze.mockResolvedValue({ errors: [] });
  recovery.mockResolvedValue({ database: true, redis: true, errors: [] });
  incident.mockResolvedValue("incident");
  pause.mockResolvedValue({ paused: 3 });
  stampOffline.mockResolvedValue({ count: 1 });
});
it("gates every verb on maintenance.manage", async () => {
  history.mockResolvedValue([]);
  await GET();
  await DELETE(request({ reason: "Recovery verified" }));
  expect(gate.mock.calls.map(([surface]) => surface)).toEqual(
    expect.arrayContaining(["maintenance.manage"]),
  );
  expect(new Set(gate.mock.calls.map(([surface]) => surface))).toEqual(
    new Set(["maintenance.manage"]),
  );
});
it("returns history without any window's bypass secret or incident id", async () => {
  const ended = {
    id: "w_old",
    phase: "OFF",
    reason: "Old window",
    bypassSecret: "old-secret",
    betterstackIncidentId: "inc_old",
    createdAt: "2026-11-01T00:00:00.000Z",
  };
  history.mockImplementation(
    async ({ select }: { select?: Record<string, true> }) => [
      select
        ? Object.fromEntries(
            Object.entries(ended).filter(([key]) => select[key]),
          )
        : ended,
    ],
  );
  getState.mockResolvedValue({
    phase: "DEGRADED",
    reason: "Upgrade",
    estimatedEnd: null,
    bypassSecret: "active-secret",
    betterstackIncidentId: null,
  });
  const res = await GET();
  // The body carries the active bypass secret, so no cache may keep it.
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  const body = await res.json();
  expect(body.history).toHaveLength(1);
  for (const row of body.history) {
    expect(row).not.toHaveProperty("bypassSecret");
    expect(row).not.toHaveProperty("betterstackIncidentId");
  }
  expect(body.state.bypassSecret).toBe("active-secret");
  expect(body.bypassCookieToken).toBe("signed");
});
it("rejects empty requests without changing state or calling a vendor", async () => {
  expect((await POST(request({}))).status).toBe(400);
  expect((await PATCH(request({}))).status).toBe(400);
  expect((await DELETE(request({}))).status).toBe(400);
  expect(setState).not.toHaveBeenCalled();
  expect(incident).not.toHaveBeenCalled();
  for (const result of lock.mock.results) {
    await expect(result.value).resolves.toMatchObject({ success: false });
  }
});
it("names INR on each dispute that blocks the window", async () => {
  urgentDisputes.mockResolvedValueOnce([
    { id: "d-1", dueAt: new Date(Date.now() + 3_600_000), amountPaise: 50_000 },
  ]);
  const response = await POST(
    request({
      phase: "OFFLINE",
      reason: "Database maintenance",
      estimatedEnd: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  );
  expect(response.status).toBe(409);
  const body = (await response.json()) as { disputes: { currency: string }[] };
  expect(body.disputes.map((d) => d.currency)).toEqual(["INR"]);
});
it("checks urgent disputes when a running window is taken offline, with the end time it already has", async () => {
  getState.mockResolvedValue({
    phase: "DEGRADED",
    estimatedEnd: new Date(Date.now() + 3_600_000).toISOString(),
    offlineActivatedAt: null,
  });
  const dispute = { id: "d-1", dueAt: new Date(), amountPaise: 50_000 };
  const close = {
    phase: "OFFLINE",
    reason: "New database",
    confirm: "OFFLINE",
  };
  urgentDisputes.mockResolvedValueOnce([dispute]);
  const refused = await PATCH(request(close));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    error: expect.stringContaining("Answer it first"),
  });
  expect(setState).not.toHaveBeenCalled();

  urgentDisputes.mockResolvedValueOnce([dispute]);
  const forced = await PATCH(request({ ...close, bypassDisputeCheck: true }));
  expect(forced.status).toBe(200);
  urgentDisputes.mockReset().mockResolvedValue([]);
});

describe("a change decided on another state of the site", () => {
  const words = { reason: "Database maintenance" };
  beforeEach(() => activeWindow.mockResolvedValue({ id: "w-2" }));

  it.each([
    ["starting", POST, { ...words, phase: "DEGRADED" }, null, "OFF"],
    ["changing", PATCH, words, "w-1", "DEGRADED"],
    ["changing the phase of", PATCH, words, "w-2", "OFFLINE"],
    ["ending", DELETE, words, "w-1", "DEGRADED"],
    ["ending again", DELETE, words, null, "OFF"],
  ])(
    "%s it is refused with nothing done",
    async (_what, verb, body, windowId, phase) => {
      getState.mockResolvedValue({ phase: "DEGRADED" });
      const res = await verb(
        request({ ...body, expected: { windowId, phase } }),
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "MAINTENANCE_CHANGED" });
      expect(setState).not.toHaveBeenCalled();
      expect(recovery).not.toHaveBeenCalled();
    },
  );

  it("goes through on the state it was decided on", async () => {
    getState.mockResolvedValue({ phase: "DEGRADED" });
    const expected = { windowId: "w-2", phase: "DEGRADED" };
    expect((await PATCH(request({ ...words, expected }))).status).toBe(200);
    expect((await DELETE(request({ ...words, expected }))).status).toBe(200);
    expect(setState).toHaveBeenCalledTimes(2);
  });
});

it("refuses to take the site offline without the typed OFFLINE, before any state change", async () => {
  const started = await POST(
    request({ phase: "OFFLINE", reason: "Database maintenance" }),
  );
  expect(started.status).toBe(400);
  getState.mockResolvedValue({ phase: "DEGRADED", offlineActivatedAt: null });
  const escalated = await PATCH(
    request({ phase: "OFFLINE", reason: "Database maintenance" }),
  );
  expect(escalated.status).toBe(400);
  expect(setState).not.toHaveBeenCalled();
  expect(incident).not.toHaveBeenCalled();
});

it("activates OFFLINE without invoking booking remediation", async () => {
  const result = await POST(
    request({
      phase: "OFFLINE",
      reason: "Database maintenance",
      confirm: "OFFLINE",
    }),
  );
  expect(result.status).toBe(200);
  expect(setState).toHaveBeenCalledWith(
    "OFFLINE",
    expect.objectContaining({
      reason: "Database maintenance",
      actor: { userId: "admin", role: "ADMIN" },
    }),
  );
  expect(drain).toHaveBeenCalledTimes(1);
  expect(pause).toHaveBeenCalledTimes(1);
  expect(audit).toHaveBeenCalledTimes(1);
  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      actorUserId: "admin",
      actorRole: "ADMIN",
      action: "maintenance.offline-activated",
      targetId: "window",
      reason: "Database maintenance",
      after: expect.objectContaining({ discountCodesPaused: 3 }),
    }),
  );
  expect(await result.json()).not.toHaveProperty("freeze");
  expect(lock).toHaveBeenCalledWith(
    "maintenance-control",
    expect.objectContaining({ failMode: "closed" }),
    expect.any(Function),
  );
});
it("retries activation with the same bypass secret and no duplicate incident", async () => {
  getState.mockResolvedValue({
    phase: "OFFLINE",
    bypassSecret: "original",
    reason: "Database maintenance",
    estimatedEnd: null,
    betterstackIncidentId: "original-incident",
  });
  const result = await POST(
    request({
      phase: "OFFLINE",
      reason: "Database maintenance",
      confirm: "OFFLINE",
    }),
  );
  expect((await result.json()).bypassSecret).toBe("original");
  expect(incident).not.toHaveBeenCalled();
});
it("does not publish OFF when recovery prerequisites fail", async () => {
  getState.mockResolvedValue({
    phase: "OFFLINE",
    offlineActivatedAt: "2026-10-22T00:00Z",
  });
  recovery.mockResolvedValue({
    database: true,
    redis: false,
    errors: ["Redis unavailable"],
  });
  expect((await DELETE(request({ reason: "Recovery verified" }))).status).toBe(
    503,
  );
  expect(setState).not.toHaveBeenCalled();
});

it("returns a retryable partial setup while preserving the OFFLINE gate", async () => {
  drain.mockResolvedValue({
    remainingSessions: 2,
    remainingChannelFreezes: 1,
    errors: ["remaining backlog"],
  });
  const response = await POST(
    request({
      phase: "OFFLINE",
      reason: "Database maintenance",
      confirm: "OFFLINE",
    }),
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    phase: "OFFLINE",
    setup: { remainingSessions: 2, remainingChannelFreezes: 1 },
  });
  expect(setState).toHaveBeenCalledWith("OFFLINE", expect.anything());
  expect(audit).not.toHaveBeenCalled();
});
it("writes no second activation row when another request stamped the window first", async () => {
  stampOffline.mockResolvedValue({ count: 0 });
  const response = await POST(
    request({
      phase: "OFFLINE",
      reason: "Database maintenance",
      confirm: "OFFLINE",
    }),
  );
  expect(response.status).toBe(200);
  expect(audit).not.toHaveBeenCalled();
});
it("requires acknowledged setup before recovering an uncertain OFFLINE activation", async () => {
  getState.mockResolvedValue({ phase: "OFFLINE", offlineActivatedAt: null });
  expect((await DELETE(request({ reason: "Recovery verified" }))).status).toBe(
    503,
  );
  expect(recovery).not.toHaveBeenCalled();
  expect(unfreeze).not.toHaveBeenCalled();
  expect(setState).not.toHaveBeenCalled();
});
it("does not rerun recovery after an already-ended window", async () => {
  expect((await DELETE(request({ reason: "Recovery verified" }))).status).toBe(
    200,
  );
  expect(recovery).not.toHaveBeenCalled();
  expect(unfreeze).not.toHaveBeenCalled();
  expect(setState).toHaveBeenCalledWith("OFF", {
    actor: { userId: "admin", role: "ADMIN" },
    auditReason: "Recovery verified",
  });
});
it("does not transition when authoritative state cannot be read", async () => {
  getState.mockRejectedValue(new Error("database unavailable"));
  expect((await DELETE(request({ reason: "Recovery verified" }))).status).toBe(
    503,
  );
  expect(setState).not.toHaveBeenCalled();
});

describe("the Better Stack incident follows the committed transition", () => {
  const offline = {
    phase: "OFFLINE",
    reason: "Database maintenance",
    estimatedEnd: null,
    bypassSecret: "secret",
    betterstackIncidentId: "incident-1",
    offlineActivatedAt: "2026-10-22T00:00Z",
  };
  const rolledBack = new Error(
    "Maintenance mirror intent failed (UpstashError)",
  );
  const publishFailed = new MaintenancePublishError("mirror write failed");
  const attached = () =>
    (stampOffline.mock.calls as [{ data: Record<string, unknown> }][]).filter(
      ([args]) => "betterstackIncidentId" in args.data,
    );

  it("starting OFFLINE opens no incident when the transition rolls back", async () => {
    setState.mockRejectedValueOnce(rolledBack);
    const response = await POST(
      request({
        phase: "OFFLINE",
        reason: "Database maintenance",
        confirm: "OFFLINE",
      }),
    );
    expect(response.status).toBe(503);
    expect(incident).not.toHaveBeenCalled();
  });

  it("starting OFFLINE opens the incident after the commit and records it on the window, even when the publish failed", async () => {
    setState.mockRejectedValueOnce(publishFailed);
    const response = await POST(
      request({
        phase: "OFFLINE",
        reason: "Database maintenance",
        confirm: "OFFLINE",
      }),
    );
    expect(response.status).toBe(503);
    expect(incident).toHaveBeenCalledTimes(1);
    expect(setState.mock.invocationCallOrder[0]).toBeLessThan(
      incident.mock.invocationCallOrder[0],
    );
    expect(attached()).toEqual([
      [
        expect.objectContaining({
          where: expect.objectContaining({
            phase: "OFFLINE",
            betterstackIncidentId: null,
          }),
          data: { betterstackIncidentId: "incident" },
        }),
      ],
    ]);
  });

  it("lifting leaves the incident open when the transition rolls back", async () => {
    getState.mockResolvedValue(offline);
    setState.mockRejectedValueOnce(rolledBack);
    expect(
      (await DELETE(request({ reason: "Recovery verified" }))).status,
    ).toBe(503);
    expect(resolveIncident).not.toHaveBeenCalled();
  });

  it("lifting resolves the incident once OFF commits, even when the publish failed", async () => {
    getState.mockResolvedValue(offline);
    setState.mockRejectedValueOnce(publishFailed);
    expect(
      (await DELETE(request({ reason: "Recovery verified" }))).status,
    ).toBe(503);
    expect(resolveIncident).toHaveBeenCalledWith("incident-1");
  });

  it("moving OFFLINE to DEGRADED leaves the incident open when the transition rolls back", async () => {
    getState.mockResolvedValue(offline);
    setState.mockRejectedValueOnce(rolledBack);
    const response = await PATCH(
      request({ phase: "DEGRADED", reason: "Schema work finished" }),
    );
    expect(response.status).toBe(503);
    expect(resolveIncident).not.toHaveBeenCalled();
  });
});
