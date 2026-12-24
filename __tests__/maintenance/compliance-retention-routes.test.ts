/** @vitest-environment node */
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
const consent = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => vi.fn());
const breach = vi.hoisted(() => vi.fn());
vi.mock("../../lib/compliance/consent-retention", () => ({
  runConsentRetentionSweeper: (opts: unknown) => consent(opts),
}));
vi.mock("../../lib/observability/system-event-retention", () => ({
  pruneSystemEvents: (opts: unknown) => events(opts),
}));
vi.mock("../../lib/compliance/databreach-deadline-alerts", () => ({
  runDataBreachDeadlineAlerts: (opts: unknown) => breach(opts),
}));
vi.mock("@sentry/nextjs", () => ({
  getIsolationScope: undefined,
  logger: { info: vi.fn() },
  flush: vi.fn(),
  captureException: vi.fn(),
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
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
import { assertNotInMaintenance } from "../../lib/maintenance-cron";

const originalSecret = process.env.CRON_SECRET;
beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = "test-cron-secret";
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  if (originalSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalSecret;
});

it.each([
  { job: "consent-retention-sweeper", run: consent },
  { job: "prune-system-events", run: events },
  { job: "databreach-deadline-alerts", run: breach },
])(
  "preserves request admission time through maintenance for $job",
  async ({ job, run }) => {
    const startedAt = 123_456;
    let now = startedAt;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(assertNotInMaintenance, { deep: true }).mockImplementationOnce(
      async () => {
        now += 16_000;
      },
    );
    run.mockResolvedValueOnce({ success: true, hasMore: true });
    const handlers = getCleanupJobHandlers(job);
    if (!handlers) throw new Error(`Missing registered job: ${job}`);
    const request = new NextRequest(
      `https://example.invalid/api/cleanup/${job}?limit=900`,
      { headers: { authorization: "Bearer test-cron-secret" } },
    );
    expect((await handlers.POST(request)).status).toBe(200);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 500, startedAt }),
    );
  },
);

it.each([
  ["", false],
  ["&delete=1", true],
  ["&delete=0", false],
])(
  "passes delete for the consent sweeper twin (%j -> %s)",
  async (query, del) => {
    consent.mockResolvedValueOnce({ success: true, hasMore: false });
    const handlers = getCleanupJobHandlers("consent-retention-sweeper");
    if (!handlers) throw new Error("Missing registered job");
    const request = new NextRequest(
      `https://example.invalid/api/cleanup/consent-retention-sweeper?limit=5${query}`,
      { headers: { authorization: "Bearer test-cron-secret" } },
    );
    expect((await handlers.POST(request)).status).toBe(200);
    expect(consent).toHaveBeenCalledWith(
      expect.objectContaining({ delete: del }),
    );
  },
);
