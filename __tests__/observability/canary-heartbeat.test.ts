/**
 * @vitest-environment node
 *
 * The ingest canary pings its own Better Stack heartbeat, so a rejecting
 * verdict pages without Resend; a skipped or held run stays silent.
 */
import { freeLease } from "../fixtures/lock-mocks";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { IngestCheck } from "@/lib/observability/ingest-canary";

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: vi.fn(),
}));
vi.mock("../../lib/maintenance-cron", async () => ({
  ...(await vi.importActual<typeof import("../../lib/maintenance-cron")>(
    "../../lib/maintenance-cron",
  )),
  assertNotInMaintenance: vi.fn(),
}));
vi.mock("../../lib/cron/run-record", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/run-record")>(
    "../../lib/cron/run-record",
  )),
  recordRouteRun: vi.fn(),
}));
vi.mock("@/lib/observability/ingest-canary", async () => ({
  ...(await vi.importActual<typeof import("@/lib/observability/ingest-canary")>(
    "@/lib/observability/ingest-canary",
  )),
  checkSentryIngest: vi.fn(),
}));
vi.mock("@/lib/observability/ingest-alert", () => ({
  sendSentryIngestAlert: vi.fn(),
}));
vi.mock("@/lib/observability/quota-alert", () => ({
  checkSentryQuota: vi.fn(),
}));

import { getCleanupJobHandlers } from "../../lib/cron/cleanup-registry";
import { CronLockHeldError, withCronLock } from "../../lib/cron/with-cron-lock";
import { checkSentryIngest } from "@/lib/observability/ingest-canary";
import { sendSentryIngestAlert } from "@/lib/observability/ingest-alert";
import { checkSentryQuota } from "@/lib/observability/quota-alert";

const SECRET = "test-cron-secret";
const HEARTBEAT = "https://uptime.betterstack.com/api/v1/heartbeat/canary";
const fetchMock = vi.fn();

const check = (verdict: IngestCheck["verdict"]): IngestCheck => ({
  verdict,
  accepted: verdict === "accepted" ? 5 : 0,
  rejections:
    verdict === "rejecting"
      ? [{ outcome: "rate_limited", reason: "usage_exceeded", count: 3 }]
      : [],
  detail: verdict === "stats-unreadable" ? "stats_v2 answered 403" : null,
});

async function runCanary() {
  const handlers = getCleanupJobHandlers("sentry-ingest-canary");
  if (!handlers) throw new Error("no cleanup twin for sentry-ingest-canary");
  const res = await handlers.POST(
    new NextRequest("https://example.test/api/cleanup/sentry-ingest-canary", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}` },
    }),
  );
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = SECRET;
  process.env.SENTRY_STATS_TOKEN = "stats-token";
  process.env.BETTERSTACK_CANARY_HEARTBEAT_URL = HEARTBEAT;
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 200 }));
  global.fetch = fetchMock;
  vi.mocked(withCronLock, { deep: true }).mockImplementation(
    async (_job, _opts, fn) => fn(freeLease()),
  );
  vi.mocked(sendSentryIngestAlert, { deep: true }).mockResolvedValue(true);
  vi.mocked(checkSentryQuota, { deep: true }).mockResolvedValue({
    status: "skipped",
    reason: "no-data",
  });
});

afterAll(() => {
  delete process.env.SENTRY_STATS_TOKEN;
  delete process.env.BETTERSTACK_CANARY_HEARTBEAT_URL;
});

describe("sentry-ingest-canary heartbeat", () => {
  it("pings the heartbeat on an accepted verdict", async () => {
    vi.mocked(checkSentryIngest, { deep: true }).mockResolvedValue(
      check("accepted"),
    );
    const { status, body } = await runCanary();
    expect(status).toBe(200);
    expect(body).toMatchObject({ healthy: true, heartbeat: "pinged" });
    expect(fetchMock).toHaveBeenCalledWith(HEARTBEAT, expect.anything());
  });

  it("pings /fail on a rejecting verdict, beside the email alert", async () => {
    vi.mocked(checkSentryIngest, { deep: true }).mockResolvedValue(
      check("rejecting"),
    );
    const { body } = await runCanary();
    expect(body).toMatchObject({
      healthy: false,
      alerted: true,
      heartbeat: "pinged-fail",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `${HEARTBEAT}/fail`,
      expect.anything(),
    );
  });

  it("sends no ping on an unreadable verdict, so the grace window pages", async () => {
    vi.mocked(checkSentryIngest, { deep: true }).mockResolvedValue(
      check("stats-unreadable"),
    );
    const { body } = await runCanary();
    expect(body).toMatchObject({ healthy: false, heartbeat: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stays silent on the token-missing skip and on a held lock", async () => {
    delete process.env.SENTRY_STATS_TOKEN;
    await expect(runCanary()).resolves.toMatchObject({
      body: { skipped: "SENTRY_STATS_TOKEN not configured" },
    });
    process.env.SENTRY_STATS_TOKEN = "stats-token";
    vi.mocked(withCronLock, { deep: true }).mockRejectedValue(
      new CronLockHeldError("sentry-ingest-canary"),
    );
    await expect(runCanary()).resolves.toMatchObject({ status: 409 });
    expect(checkSentryIngest).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the verdict when the ping fails", async () => {
    vi.mocked(checkSentryIngest, { deep: true }).mockResolvedValue(
      check("accepted"),
    );
    fetchMock.mockRejectedValueOnce(new Error("ECONNRESET"));
    await expect(runCanary()).resolves.toMatchObject({
      status: 200,
      body: { healthy: true, heartbeat: "ping-failed" },
    });
  });

  it("has already pinged when the quota check throws", async () => {
    vi.mocked(checkSentryIngest, { deep: true }).mockResolvedValue(
      check("accepted"),
    );
    vi.mocked(checkSentryQuota, { deep: true }).mockRejectedValue(
      new Error("quota read"),
    );
    await expect(runCanary()).resolves.toMatchObject({ status: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(HEARTBEAT, expect.anything());
  });

  it("pings while the alert email is still pending", async () => {
    vi.mocked(checkSentryIngest, { deep: true }).mockResolvedValue(
      check("rejecting"),
    );
    let finishAlert: (sent: boolean) => void = () => undefined;
    vi.mocked(sendSentryIngestAlert, { deep: true }).mockReturnValue(
      new Promise((resolve) => {
        finishAlert = resolve;
      }),
    );
    const run = runCanary();
    // Enough turns for the run to reach its alert and go no further.
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    const alertsStarted = vi.mocked(sendSentryIngestAlert, { deep: true }).mock
      .calls.length;
    const pingsWhilePending = fetchMock.mock.calls.map(([url]) => url);
    finishAlert(true);
    await run;
    expect(alertsStarted).toBe(1);
    expect(pingsWhilePending).toEqual([`${HEARTBEAT}/fail`]);
  });
});
