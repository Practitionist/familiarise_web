/** @vitest-environment node */
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
const prune = vi.hoisted(() => vi.fn());
vi.mock("../../scripts/cleanup/prune-system-job-executions", () => ({
  pruneSystemJobExecutions: (opts: unknown) => prune(opts),
}));
vi.mock("@sentry/nextjs", () => ({
  logger: { info: vi.fn() },
  flush: vi.fn(),
  captureException: vi.fn(),
}));
vi.mock("../../lib/maintenance-cron", () => ({
  assertNotInMaintenance: vi.fn(),
  MaintenanceActiveError: class MaintenanceActiveError extends Error {},
  MaintenanceUnavailableError: class MaintenanceUnavailableError extends Error {},
}));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));
import { NextRequest } from "next/server";
import { getCleanupJobHandlers } from "../../lib/cron/cleanup-registry";

const original = process.env.CRON_SECRET;
beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = "test-cron-secret";
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  if (original === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = original;
});
function request(query = "", authenticated = true) {
  return new NextRequest(
    `https://example.invalid/api/cleanup/prune-system-job-executions${query}`,
    {
      headers: authenticated
        ? { authorization: "Bearer test-cron-secret" }
        : {},
    },
  );
}
function handlers() {
  const value = getCleanupJobHandlers("prune-system-job-executions");
  if (!value) throw new Error("Missing retention registry entry");
  return value;
}
it("forwards the request start budget and clamped row limit through guard delay", async () => {
  const startedAt = 123_456;
  let now = startedAt;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { assertNotInMaintenance } =
    (await import("../../lib/maintenance-cron")) as unknown as {
      assertNotInMaintenance: Mock;
    };
  assertNotInMaintenance.mockImplementationOnce(async () => {
    now += 16_000;
  });
  prune.mockResolvedValue({ success: true, hasMore: true });
  const response = await handlers().POST(request("?limit=900"));
  expect(prune).toHaveBeenCalledWith({ limit: 500, startedAt });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, hasMore: true });
});
it.each(["?limit=", "?limit=-1", "?limit=1.5"])(
  "rejects malformed limit %s before the core runs",
  async (query) => {
    expect((await handlers().POST(request(query))).status).toBe(400);
    expect(prune).not.toHaveBeenCalled();
  },
);
it("rejects a missing bearer before the core runs", async () => {
  expect((await handlers().POST(request("", false))).status).toBe(401);
  expect(prune).not.toHaveBeenCalled();
});
it("returns failure when a later phase crashes", async () => {
  prune.mockRejectedValue(new Error("database unavailable"));
  expect((await handlers().POST(request())).status).toBe(500);
});
