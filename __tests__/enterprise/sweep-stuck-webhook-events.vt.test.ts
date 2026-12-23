/**
 * @vitest-environment node
 */

/**
 * #785 (task #10) — B5 stuck-webhook sweeper. Re-drives WebhookEvent rows left
 * isProcessed=false after an after()-callback crash, reconstructing the envelope
 * the per-event schemas require (entity/account_id/contains/created_at) and
 * routing through the real dispatch. Pins the loop + reconstruction + the
 * success/fail/throw accounting.
 */

// Factories create the jest.fn()s inline (retrieved via the mocked modules
// below) — referencing outer consts here would hit import-hoisting init order.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    webhookEvent: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  },
}));
vi.mock("../../app/api/webhooks/razorpay-dispatch", () => ({
  processRazorpayWebhookEvent: vi.fn(),
}));
vi.mock("../../lib/stream/webhook-dispatch", () => ({
  processStreamEvent: vi.fn(),
}));

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: vi.fn(
    (
      await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
        "../fixtures/lock-mocks.vt",
      )
    ).runWithLease,
  ),
  CronLockHeldError: class CronLockHeldError extends Error {},
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
}));

vi.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: async (_args: unknown, report?: () => void) => {
    report?.();
    return true;
  },
}));

vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: vi.fn(),
}));

import prisma from "../../lib/prisma";
import { reportSentryMessage } from "../../lib/observability/report";
import { processRazorpayWebhookEvent } from "../../app/api/webhooks/razorpay-dispatch";
import { processStreamEvent } from "../../lib/stream/webhook-dispatch";
import { sweepStuckWebhookEvents } from "../../scripts/cleanup/sweep-stuck-webhook-events";
import {
  applyErrorBudget,
  resetSentryBudgetState,
} from "../../sentry.shared.config";

const mockWe = {
  findMany: prisma.webhookEvent.findMany as Mock,
  findUnique: prisma.webhookEvent.findUnique as Mock,
  update: prisma.webhookEvent.update as Mock,
  updateMany: prisma.webhookEvent.updateMany as Mock,
};
const mockProcess = processRazorpayWebhookEvent as Mock;

const stuckRow = (over: Record<string, unknown> = {}) => ({
  eventId: "payment.captured:pay_1",
  eventType: "payment.captured",
  provider: "RAZORPAY",
  payload: { payment: { entity: { id: "pay_1" } } },
  receivedAt: new Date("2026-06-01T00:00:00Z"),
  claimedAt: null as Date | null | undefined,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockWe.update.mockResolvedValue({});
  mockWe.updateMany.mockResolvedValue({ count: 1 });
});

describe("sweepStuckWebhookEvents", () => {
  it("a LOST claim (claimedAt raced) skips the re-drive entirely", async () => {
    const ev = stuckRow();
    mockWe.findMany.mockResolvedValue([ev]);
    mockWe.updateMany.mockResolvedValue({ count: 0 });

    const result = await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(processRazorpayWebhookEvent).not.toHaveBeenCalled();
    expect(result.recovered).toBe(0);
  });

  it("the claim CAS keys strictly on isProcessed: false and exact claimedAt, keeping the last failure", async () => {
    const ev = stuckRow();
    mockWe.findMany.mockResolvedValue([ev]);
    mockWe.updateMany.mockResolvedValue({ count: 1 });

    await sweepStuckWebhookEvents({ staleMinutes: 6 });

    const [claim] = mockWe.updateMany.mock.calls;
    expect(claim[0].where).toEqual({
      eventId: ev.eventId,
      isProcessed: false,
      claimedAt: ev.claimedAt,
    });
    expect(claim[0].data).toEqual({
      claimedAt: expect.any(Date),
      deferCount: { increment: 1 },
    });
    expect(claim[0].where.receivedAt).toBeUndefined();
    expect(claim[0].data.receivedAt).toBeUndefined();
  });

  it("re-drives a stuck event across the razorpay and stream providers", async () => {
    mockWe.findMany.mockResolvedValue([stuckRow()]);
    mockProcess.mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({ error: null, isProcessed: true });

    const r = await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(r).toMatchObject({ scanned: 1, recovered: 1, stillFailing: 0 });
    expect(reportSentryMessage).not.toHaveBeenCalled();

    const where = mockWe.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      provider: { in: ["RAZORPAY", "STREAM"] },
    });
    expect(where.OR).toEqual([
      { isProcessed: false, error: null },
      expect.objectContaining({ error: { not: null } }),
    ]);
    // No age bound on the errored arm: past the cap the sweep stamps the row.
    expect(where.OR[1].receivedAt).toBeUndefined();

    const [env, evType, evId] = mockProcess.mock.calls[0];
    expect(env).toMatchObject({
      entity: "event",
      event: "payment.captured",
      contains: ["payment"],
      payload: { payment: { entity: { id: "pay_1" } } },
    });
    expect(typeof env.account_id).toBe("string");
    // A row that kept only its payload has no signed envelope time to give back.
    expect(env.created_at).toBeUndefined();
    expect(evType).toBe("payment.captured");
    expect(evId).toBe("payment.captured:pay_1");
  });

  it("routes a stuck Stream row to the Stream dispatcher and never the payment one", async () => {
    mockWe.findMany.mockResolvedValue([
      { ...stuckRow(), provider: "STREAM", eventType: "call.ended" },
    ]);
    (processStreamEvent as Mock).mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({ error: null, isProcessed: true });

    await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(processStreamEvent).toHaveBeenCalledTimes(1);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it("hands back a row stored whole as it was signed, envelope time included", async () => {
    const signedEvent = {
      entity: "event",
      account_id: "acc_1",
      event: "payment.captured",
      contains: ["payment"],
      created_at: 1_764_000_060,
      payload: { payment: { entity: { id: "pay_1" } } },
    };
    mockWe.findMany.mockResolvedValue([stuckRow({ payload: signedEvent })]);
    mockProcess.mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({ error: null, isProcessed: true });

    await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(mockProcess.mock.calls[0][0]).toEqual(signedEvent);
  });

  it("a re-drive that still errors counts as stillFailing, not recovered", async () => {
    mockWe.findMany.mockResolvedValue([stuckRow()]);
    mockProcess.mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({
      error: "handler boom",
      isProcessed: false,
    });

    const r = await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(r.recovered).toBe(0);
    expect(r.stillFailing).toBe(1);
    expect(r.errors[0]).toContain("handler boom");
    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
    expect(reportSentryMessage).toHaveBeenCalledWith(
      expect.stringContaining(
        "1 re-driven webhook event(s) failing in a new way",
      ),
      expect.objectContaining({ expected: false, level: "error" }),
    );
    // The run pages its new failures itself, so the dispatch is told not to.
    expect(mockProcess.mock.calls[0][5]).toEqual({
      priorError: null,
      callerReports: true,
    });
  });

  it("lists the new failures' kinds, ids and errors in the run report", async () => {
    mockWe.findMany.mockResolvedValue([stuckRow()]);
    mockProcess.mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({
      error: "Query read timeout",
      isProcessed: false,
    });

    await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(reportSentryMessage).toHaveBeenCalledWith(
      expect.stringContaining(
        "1 re-driven webhook event(s) failing in a new way",
      ),
      expect.objectContaining({
        extra: expect.objectContaining({
          failureKinds: ["Query read timeout"],
          ids: ["payment.captured:pay_1"],
          errors: ["payment.captured:pay_1: Query read timeout"],
        }),
      }),
    );
  });

  it("the real budget filter sends a run whose new kind is not its first error", async () => {
    resetSentryBudgetState();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = async (failures: Array<[string, string]>) => {
      mockWe.findMany.mockResolvedValueOnce(
        failures.map(([eventId]) => stuckRow({ eventId })),
      );
      mockProcess.mockResolvedValue(undefined);
      for (const [, error] of failures) {
        mockWe.findUnique.mockResolvedValueOnce({ error, isProcessed: false });
      }
      (reportSentryMessage as Mock).mockClear();
      await sweepStuckWebhookEvents({ staleMinutes: 6 });
      const [message, opts] = (reportSentryMessage as Mock).mock.calls[0];
      // The event as report.ts hands it to beforeSend.
      return applyErrorBudget({
        message,
        level: opts.level,
        tags: { subsystem: opts.subsystem, op: opts.op, expected: "false" },
        extra: opts.extra,
        fingerprint: opts.fingerprint,
      });
    };
    const notFound = "Payment record not found for intent: order_A";

    expect(await run([["payment.captured:pay_1", notFound]])).not.toBeNull();
    expect(
      await run([
        ["payment.captured:pay_2", notFound],
        ["payment.captured:pay_3", "Query read timeout"],
      ]),
    ).not.toBeNull();
    // The throttle still holds a run whose kinds were all sent already.
    expect(await run([["payment.captured:pay_4", notFound]])).toBeNull();
  });

  it("leaves a terminal stamp to the dispatch that wrote it", async () => {
    mockWe.findMany.mockResolvedValue([
      stuckRow({
        error: "schema mismatch: payment.captured — x: Required",
        receivedAt: new Date(Date.now() - 25 * 3_600_000),
      }),
    ]);
    mockProcess.mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({
      error: "permanent: schema mismatch: payment.captured — x: Required",
      isProcessed: false,
    });

    const r = await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(r).toMatchObject({ stillFailing: 1, newFailures: 0 });
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });

  it("still pages the new failures when a later pass throws", async () => {
    const full = Array.from({ length: 2 }, (_, i) =>
      stuckRow({ eventId: `payment.captured:pay_${i}` }),
    );
    mockWe.findMany
      .mockResolvedValueOnce(full)
      .mockRejectedValueOnce(new Error("connection reset"));
    mockProcess.mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({ error: "boom", isProcessed: false });

    await expect(
      sweepStuckWebhookEvents({ staleMinutes: 6, limit: 2 }),
    ).rejects.toThrow("connection reset");

    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
  });

  it("a throw mid-dispatch is caught and CAS-updated with rotated claimedAt + error", async () => {
    mockWe.findMany.mockResolvedValue([stuckRow()]);
    mockProcess.mockRejectedValue(new Error("kaboom"));

    const r = await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(r.stillFailing).toBe(1);
    expect(mockWe.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          eventId: "payment.captured:pay_1",
          isProcessed: false,
          claimedAt: expect.any(Date),
        },
        data: expect.objectContaining({
          isProcessed: false,
          processedAt: null,
          claimedAt: expect.any(Date),
          error: "sweep-failed: kaboom",
        }),
      }),
    );
  });

  it("an errored event past the give-up cap is stamped gave up by compare-and-set, with its last error, and is not re-driven", async () => {
    const lastError = "Payment record not found for intent: order_x";
    const ev = stuckRow({ error: lastError });
    mockWe.findMany.mockResolvedValue([ev]);

    const result = await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(mockProcess).not.toHaveBeenCalled();
    expect(mockWe.updateMany).toHaveBeenCalledTimes(1);
    expect(mockWe.updateMany).toHaveBeenCalledWith({
      where: {
        eventId: ev.eventId,
        isProcessed: false,
        claimedAt: ev.claimedAt,
        error: lastError,
      },
      data: {
        claimedAt: expect.any(Date),
        error:
          "gave up: still failing after 168h: Payment record not found for intent: order_x",
      },
    });
    expect(result.gaveUp).toBe(1);
  });

  it("empty scan -> no-op", async () => {
    mockWe.findMany.mockResolvedValue([]);
    const r = await sweepStuckWebhookEvents();
    expect(r).toMatchObject({ scanned: 0, recovered: 0, stillFailing: 0 });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it("a re-drive that stays deferred is counted as deferred, not recovered", async () => {
    const recent = new Date(Date.now() - 60 * 60_000);
    mockWe.findMany.mockResolvedValue([
      stuckRow({ eventId: "refund.created:rfnd_1", receivedAt: recent }),
    ]);
    mockProcess.mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({ error: null, isProcessed: false });

    const r = await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(r).toMatchObject({
      scanned: 1,
      recovered: 0,
      stillFailing: 0,
      deferred: 1,
      gaveUp: 0,
    });
    expect(mockWe.update).not.toHaveBeenCalled();
  });

  it("a deferred event past the give-up cap is terminally marked via CAS updateMany with rotated claimedAt", async () => {
    const old = new Date(Date.now() - 200 * 60 * 60_000);
    mockWe.findMany.mockResolvedValue([
      stuckRow({ eventId: "refund.created:rfnd_2", receivedAt: old }),
    ]);
    mockProcess.mockResolvedValue(undefined);
    mockWe.findUnique.mockResolvedValue({ error: null, isProcessed: false });

    const r = await sweepStuckWebhookEvents({ staleMinutes: 6 });

    expect(r).toMatchObject({ deferred: 0, gaveUp: 1, recovered: 0 });
    expect(mockWe.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          eventId: "refund.created:rfnd_2",
          isProcessed: false,
          claimedAt: expect.any(Date),
        },
        data: expect.objectContaining({
          isProcessed: false,
          processedAt: null,
          claimedAt: expect.any(Date),
          error: "gave up: payment never arrived",
        }),
      }),
    );
    expect(r.errors[0]).toContain("gave up");
  });
});
