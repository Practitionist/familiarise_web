/**
 * @vitest-environment node
 */

/**
 * #785 (task #25) — abandoned overage-charge sweeper. Never-paid PENDING
 * CHARGE_MEMBER side-charges count toward the per-cycle circuit-breaker ceiling
 * (cycleOverageSoFarPaise excludes only REVERSED/FAILED). This job FAILs
 * the abandoned ones so they stop blocking legit bookings.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => {
  const client = {
    overageEvent: { findMany: vi.fn() },
    // #812 — the sweep claims per-event in a tx (FAIL + basePaise restore).
    $transaction: vi.fn(
      (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(client),
    ),
  };
  return { __esModule: true, default: client };
});
vi.mock("../../lib/payments/billing/overage-transitions", () => ({
  transitionOverage: vi.fn(),
}));
vi.mock("../../lib/payments/billing/overage-base-carve", () => ({
  restoreOverageBaseCarve: vi.fn().mockResolvedValue("restored"),
}));
vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn().mockResolvedValue(undefined);
  // `*Safe` is the one the sweep calls for audit writes. Returning a
  // hand-resolved promise lets a test observe how many writes the sweep holds
  // open at once, which is the whole point: the batch change exists so that
  // number stops scaling with `limit`.
  const recordSystemErrorSafe = vi.fn(() => {
    auditWriteDepth += 1;
    auditWritePeak = Math.max(auditWritePeak, auditWriteDepth);
    return new Promise<void>((resolve) => {
      auditReleases.push(() => {
        auditWriteDepth -= 1;
        resolve();
      });
    });
  });
  return {
    recordSystemError,
    recordSystemErrorSafe,
  };
});

// `let` is enough: the mock above only reads these when a mocked call runs
// during a test, long after this declaration has initialised them.
let auditWriteDepth = vi.hoisted(() => 0);
let auditWritePeak = vi.hoisted(() => 0);
let auditReleases: Array<() => void> = vi.hoisted(() => []);

// #476 — the sweep cores are now wrapped in withCronLock; pass through so
// these unit tests exercise the sweep logic, not the lock (covered in
// with-cron-lock.test.ts).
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

const mockReportError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReportError(...args),
}));

import prisma from "../../lib/prisma";
import { transitionOverage } from "../../lib/payments/billing/overage-transitions";
import { restoreOverageBaseCarve } from "../../lib/payments/billing/overage-base-carve";
import { recordSystemErrorSafe } from "../../lib/enterprise/system-events";
import { sweepAbandonedOverageCharges } from "../../scripts/cleanup/sweep-abandoned-overage-charges";

const mockFindMany = (prisma as unknown as { overageEvent: { findMany: Mock } })
  .overageEvent.findMany;
const mockTransition = transitionOverage as Mock;
const mockRestore = restoreOverageBaseCarve as Mock;
const mockSafeAudit = recordSystemErrorSafe as Mock;

beforeEach(() => {
  vi.clearAllMocks();
  // Default: the normal path, no audit writes. The batching test opts in.
  mockRestore.mockResolvedValue("restored");
  mockTransition.mockResolvedValue(1);
  auditWriteDepth = 0;
  auditWritePeak = 0;
  auditReleases = [];
});

describe("sweepAbandonedOverageCharges (#785)", () => {
  it("FAILs abandoned PENDING CHARGE_MEMBER charges to free the ceiling", async () => {
    mockFindMany.mockResolvedValue([{ id: "ov_1" }, { id: "ov_2" }]);
    mockTransition.mockResolvedValue(2);

    const r = await sweepAbandonedOverageCharges({ ageDays: 7 });

    expect(r).toMatchObject({ scanned: 2, failed: 2 });
    const where = mockFindMany.mock.calls[0][0].where;
    expect(where.chargeStatus).toBe("PENDING");
    expect(where.overageBehavior).toBe("CHARGE_MEMBER");
    expect(where.createdAt).toHaveProperty("lt");
    // Only never-STARTED side-charges: no payment, or a non-SUCCEEDED payment
    // whose paymentIntent is still the synthetic `overage:<parentId>` (the order
    // route overwrites it with the real gateway id once the member opens
    // checkout). #785 — a charge whose intent was replaced may be captured-but-
    // webhook-stuck, so it must NOT be swept (FAILing it would strand money).
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { paymentId: null },
        {
          payment: {
            is: {
              paymentStatus: { not: "SUCCEEDED" },
              paymentIntent: { startsWith: "overage:" },
            },
          },
        },
      ]),
    );
    // #812 — per-event tx now: PENDING→FAILED claim (transitionOverage
    // appends the legal-from guard) + basePaise restore land together,
    // stamping an auditable write-off reason (#779 §A).
    expect(mockTransition).toHaveBeenCalledTimes(2);
    for (const id of ["ov_1", "ov_2"]) {
      expect(mockTransition).toHaveBeenCalledWith(
        expect.anything(),
        { id },
        "FAILED",
        { chargeFailureReason: "Payment not started within 7 days" },
      );
    }
  });

  it("bounds concurrent audit writes instead of opening one per invoiced parent", async () => {
    const COUNT = 40;
    mockFindMany.mockResolvedValue(
      Array.from({ length: COUNT }, (_, i) => ({ id: `ov_${i}` })),
    );
    mockTransition.mockResolvedValue(1);
    // Every parent was already invoiced, so every iteration takes the audit
    // branch — this is the shape that used to open `limit` writes at once.
    mockRestore.mockResolvedValue("invoiced");

    auditWriteDepth = 0;
    auditWritePeak = 0;
    auditReleases = [];

    // The sweep only advances past a batch when those writes settle, so drain
    // them as they appear rather than awaiting the whole sweep first.
    const run = sweepAbandonedOverageCharges({ ageDays: 7, limit: COUNT });
    const pump = (async () => {
      for (let i = 0; i < COUNT + 2; i += 1) {
        await Promise.resolve();
        while (auditReleases.length > 0) auditReleases.shift()!();
        await new Promise((r) => setImmediate(r));
      }
    })();
    const r = await Promise.all([run, pump]).then(([result]) => result);

    expect(r.failed).toBe(COUNT);
    // The regression: 40 concurrent writes against a pool documented at
    // PG_POOL_MAX=1 (lib/prisma.ts:63). They queue past the connection timeout,
    // and `*Safe` resolves even on failure, so the sweep could report success
    // having durably recorded nothing.
    expect(auditWritePeak).toBeLessThanOrEqual(10);
    // And the writes are still all made — batching must not drop them.
    expect(mockSafeAudit).toHaveBeenCalledTimes(COUNT);
    // The audit rows skip Sentry; the run reports once with the count.
    for (const call of mockSafeAudit.mock.calls) {
      expect(call[0]).toMatchObject({ skipSentry: true });
    }
    expect(mockReportError).toHaveBeenCalledTimes(1);
    expect(mockReportError.mock.calls[0][1].extra.count).toBe(COUNT);
  });

  it("empty scan → no transition", async () => {
    mockFindMany.mockResolvedValue([]);
    const r = await sweepAbandonedOverageCharges();
    expect(r).toMatchObject({ scanned: 0, failed: 0 });
    expect(mockTransition).not.toHaveBeenCalled();
  });
});
