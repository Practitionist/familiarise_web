/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  flush: vi.fn().mockResolvedValue(true),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  CronLockHeldError: class CronLockHeldError extends Error {},
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
  withCronLock: vi.fn(),
}));
vi.mock("../../lib/maintenance-cron", () => ({
  assertNotInMaintenance: vi.fn(),
  MaintenanceActiveError: class MaintenanceActiveError extends Error {},
  MaintenanceUnavailableError: class MaintenanceUnavailableError extends Error {},
}));
vi.mock("../../jobs/notifications/drain-notification-outbox", () => ({
  drainNotificationOutbox: vi.fn(),
}));
vi.mock("../../lib/cron/dispatch-background", () => ({
  dispatchBackgroundJob: vi.fn(),
}));

vi.mock("../../lib/payments/billing/reconcile-invoice-payments", () => ({
  reconcileOrgInvoicePayments: vi.fn(),
}));

import { reconcileOrgInvoicePayments } from "../../lib/payments/billing/reconcile-invoice-payments";
import { getCleanupJobHandlers } from "../../lib/cron/cleanup-registry";
import { drainNotificationOutbox } from "../../jobs/notifications/drain-notification-outbox";
import { dispatchBackgroundJob } from "../../lib/cron/dispatch-background";

const SECRET = "test-cron-secret";

function request(slug: string): NextRequest {
  return {
    headers: new Headers({ authorization: `Bearer ${SECRET}` }),
    nextUrl: new URL(`https://example.test/api/cleanup/${slug}`),
  } as unknown as NextRequest;
}

async function hit(slug: string) {
  const handlers = getCleanupJobHandlers(slug);
  if (!handlers) throw new Error(`no cleanup twin for ${slug}`);
  const res = await handlers.POST(request(slug));
  return { status: res.status, outcome: res.headers.get("x-job-outcome") };
}

describe("cleanup registry status callbacks are authoritative", () => {
  beforeEach(() => {
    process.env.CRON_SECRET = SECRET;
    vi.clearAllMocks();
  });

  const drainResult = (errors: string[]) => ({
    scanned: 3,
    sent: 2,
    retried: 0,
    deadLettered: 0,
    errors,
  });

  it("drain-notification-outbox answers 500 when a row errored, not the inferred 207", async () => {
    vi.mocked(drainNotificationOutbox, { deep: true }).mockResolvedValue(
      drainResult(["Novu 502"]) as never,
    );
    await expect(hit("drain-notification-outbox")).resolves.toEqual({
      status: 500,
      outcome: "failure",
    });
  });

  it("drain-notification-outbox answers 200 on a clean drain", async () => {
    vi.mocked(drainNotificationOutbox, { deep: true }).mockResolvedValue(
      drainResult([]) as never,
    );
    await expect(hit("drain-notification-outbox")).resolves.toEqual({
      status: 200,
      outcome: "success",
    });
  });

  it("transfer-recordings acknowledges dispatch without running a synchronous copy", async () => {
    vi.mocked(dispatchBackgroundJob, { deep: true }).mockResolvedValue({
      accepted: true,
      job: "transfer-recordings",
    });
    await expect(hit("transfer-recordings")).resolves.toEqual({
      status: 202,
      outcome: "success",
    });
    expect(dispatchBackgroundJob).toHaveBeenCalledWith("transfer-recordings");
  });
  it("does not acknowledge failed worker admission", async () => {
    vi.mocked(dispatchBackgroundJob, { deep: true }).mockRejectedValue(
      new Error("HTTP 503"),
    );
    await expect(hit("transfer-recordings")).resolves.toEqual({
      status: 500,
      outcome: "failure",
    });
  });

  it.each([
    { success: true, unapplied: 1, expectedStatus: 207, outcome: "success" },
    { success: false, unapplied: 1, expectedStatus: 500, outcome: "failure" },
    { success: true, unapplied: 0, expectedStatus: 200, outcome: "success" },
  ])(
    "separates parked invoice liability from worker failures ($expectedStatus)",
    async ({ success, unapplied, expectedStatus, outcome }) => {
      vi.mocked(reconcileOrgInvoicePayments, { deep: true }).mockResolvedValue({
        success,
        scanned: 1,
        captured: unapplied,
        paid: 0,
        unapplied,
        live: 0,
        empty: 0,
        failed: success ? 0 : 1,
        checkpoint: "invoice-a",
        errors: [],
        timestamp: new Date().toISOString(),
      });
      await expect(hit("reconcile-org-invoice-payments")).resolves.toEqual({
        status: expectedStatus,
        outcome,
      });
    },
  );
});
