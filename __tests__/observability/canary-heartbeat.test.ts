/**
 * @jest-environment node
 *
 * The ingest canary pings its own Better Stack heartbeat, so a rejecting
 * verdict pages without Resend; a skipped or held run stays silent.
 */
import type { NextRequest } from "next/server";
import type { IngestCheck } from "@/lib/observability/ingest-canary";

jest.mock("@sentry/nextjs", () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  flush: jest.fn().mockResolvedValue(true),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  CronLockHeldError: class CronLockHeldError extends Error {},
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
  withCronLock: jest.fn(),
}));
jest.mock("../../lib/maintenance-cron", () => ({
  assertNotInMaintenance: jest.fn(),
  MaintenanceActiveError: class MaintenanceActiveError extends Error {},
  MaintenanceUnavailableError: class MaintenanceUnavailableError extends Error {},
}));
jest.mock("../../lib/cron/run-record", () => ({
  ...jest.requireActual("../../lib/cron/run-record"),
  recordRouteRun: jest.fn(),
}));
jest.mock("@/lib/observability/ingest-canary", () => ({
  ...jest.requireActual("@/lib/observability/ingest-canary"),
  checkSentryIngest: jest.fn(),
}));
jest.mock("@/lib/observability/ingest-alert", () => ({
  sendSentryIngestAlert: jest.fn(),
}));
jest.mock("@/lib/observability/quota-alert", () => ({
  checkSentryQuota: jest.fn(),
}));

import { getCleanupJobHandlers } from "../../lib/cron/cleanup-registry";
import { CronLockHeldError, withCronLock } from "../../lib/cron/with-cron-lock";
import { checkSentryIngest } from "@/lib/observability/ingest-canary";
import { sendSentryIngestAlert } from "@/lib/observability/ingest-alert";
import { checkSentryQuota } from "@/lib/observability/quota-alert";

const SECRET = "test-cron-secret";
const HEARTBEAT = "https://uptime.betterstack.com/api/v1/heartbeat/canary";
const fetchMock = jest.fn();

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
  const res = await handlers.POST({
    headers: new Headers({ authorization: `Bearer ${SECRET}` }),
    nextUrl: new URL("https://example.test/api/cleanup/sentry-ingest-canary"),
  } as unknown as NextRequest);
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.CRON_SECRET = SECRET;
  process.env.SENTRY_STATS_TOKEN = "stats-token";
  process.env.BETTERSTACK_CANARY_HEARTBEAT_URL = HEARTBEAT;
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 200 }));
  global.fetch = fetchMock;
  jest
    .mocked(withCronLock)
    .mockImplementation(async (_job, _opts, fn) => fn() as never);
  jest.mocked(sendSentryIngestAlert).mockResolvedValue(true);
  jest.mocked(checkSentryQuota).mockResolvedValue({ status: "ok" } as never);
});

afterAll(() => {
  delete process.env.SENTRY_STATS_TOKEN;
  delete process.env.BETTERSTACK_CANARY_HEARTBEAT_URL;
});

describe("sentry-ingest-canary heartbeat", () => {
  it("pings the heartbeat on an accepted verdict", async () => {
    jest.mocked(checkSentryIngest).mockResolvedValue(check("accepted"));
    const { status, body } = await runCanary();
    expect(status).toBe(200);
    expect(body).toMatchObject({ healthy: true, heartbeat: "pinged" });
    expect(fetchMock).toHaveBeenCalledWith(HEARTBEAT, expect.anything());
  });

  it("pings /fail on a rejecting verdict, beside the email alert", async () => {
    jest.mocked(checkSentryIngest).mockResolvedValue(check("rejecting"));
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
    jest.mocked(checkSentryIngest).mockResolvedValue(check("stats-unreadable"));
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
    jest
      .mocked(withCronLock)
      .mockRejectedValue(new CronLockHeldError("sentry-ingest-canary"));
    await runCanary();
    expect(checkSentryIngest).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the verdict when the ping fails", async () => {
    jest.mocked(checkSentryIngest).mockResolvedValue(check("accepted"));
    fetchMock.mockRejectedValueOnce(new Error("ECONNRESET"));
    await expect(runCanary()).resolves.toMatchObject({
      status: 200,
      body: { healthy: true, heartbeat: "ping-failed" },
    });
  });

  it("has already pinged when the quota check throws", async () => {
    jest.mocked(checkSentryIngest).mockResolvedValue(check("accepted"));
    jest.mocked(checkSentryQuota).mockRejectedValue(new Error("quota read"));
    await expect(runCanary()).resolves.toMatchObject({ status: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(HEARTBEAT, expect.anything());
  });

  it("pings while the alert email is still pending", async () => {
    jest.mocked(checkSentryIngest).mockResolvedValue(check("rejecting"));
    let finishAlert: (sent: boolean) => void = () => undefined;
    jest.mocked(sendSentryIngestAlert).mockReturnValue(
      new Promise((resolve) => {
        finishAlert = resolve;
      }),
    );
    const run = runCanary();
    // Enough turns for the run to reach its alert and go no further.
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    const alertsStarted = jest.mocked(sendSentryIngestAlert).mock.calls.length;
    const pingsWhilePending = fetchMock.mock.calls.map(([url]) => url);
    finishAlert(true);
    await run;
    expect(alertsStarted).toBe(1);
    expect(pingsWhilePending).toEqual([`${HEARTBEAT}/fail`]);
  });
});
