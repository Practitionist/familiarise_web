/**
 * @jest-environment node
 */

/**
 * #785 (task #23) — captured-but-uncredited wallet top-up reconciler. Re-runs the
 * idempotent confirmTopUp for top-ups whose confirm/ledger post rolled back
 * (capturedAt + gatewayPaymentId set outside the tx, still PENDING or FAILED). Pins the
 * query shape + the recredit/already-confirmed/failure accounting.
 */
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { walletTopUp: { findMany: jest.fn() } },
}));
jest.mock("../../lib/api/organizations/wallet", () => ({
  confirmTopUp: jest.fn(),
}));

// #476 — the sweep cores are now wrapped in withCronLock; pass through so
// these unit tests exercise the sweep logic, not the lock (covered in
// with-cron-lock.test.ts).
const mockLease = { controller: new AbortController() };
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: jest.fn(
    (
      _job: string,
      _opts: unknown,
      fn: (lease: { signal: AbortSignal }) => unknown,
    ) => fn({ signal: mockLease.controller.signal }),
  ),
  CronLockHeldError: class CronLockHeldError extends Error {},
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
}));

import prisma from "../../lib/prisma";
import { confirmTopUp } from "../../lib/api/organizations/wallet";
import { sweepOrphanedTopupCaptures } from "../../scripts/cleanup/sweep-orphaned-topup-captures";

const mockFindMany = (
  prisma as unknown as { walletTopUp: { findMany: jest.Mock } }
).walletTopUp.findMany;
const mockConfirm = confirmTopUp as jest.Mock;

const orphan = (o: Record<string, unknown> = {}) => ({
  clientIdempotencyKey: "we_1",
  gatewayPaymentId: "pay_1",
  amountPaise: 50000,
  ...o,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockLease.controller = new AbortController();
});

describe("sweepOrphanedTopupCaptures (#785)", () => {
  it("re-credits a captured-but-uncredited top-up via the idempotent confirm", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 100000 });

    const r = await sweepOrphanedTopupCaptures({ graceMinutes: 5 });

    expect(r).toMatchObject({ scanned: 1, recredited: 1, stillFailing: 0 });
    expect(mockConfirm).toHaveBeenCalledWith(expect.anything(), {
      clientIdempotencyKey: "we_1",
      gatewayPaymentId: "pay_1",
      amountPaise: 50000,
    });
    // query: PENDING or FAILED + captured (capturedAt range, which excludes null) + paid id
    const where = mockFindMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ["PENDING", "FAILED"] });
    expect(where.gatewayPaymentId).toEqual({ not: null });
    expect(where.capturedAt).toHaveProperty("lt");
  });

  it("already-CONFIRMED (confirmed=false) is not counted as recredited", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockConfirm.mockResolvedValue({ confirmed: false });

    const r = await sweepOrphanedTopupCaptures();

    expect(r.recredited).toBe(0);
    expect(r.stillFailing).toBe(0);
  });

  it("a card refund that could not be sent counts as stillFailing; one the gateway holds does not", async () => {
    mockFindMany.mockResolvedValue([orphan(), orphan()]);
    const owed = { reason: "ACCOUNT_CLOSED" };
    mockConfirm
      .mockResolvedValueOnce({
        confirmed: false,
        lateCaptureRefund: { ...owed, refundIssued: false },
      })
      .mockResolvedValueOnce({
        confirmed: false,
        lateCaptureRefund: { ...owed, refundIssued: true },
      });

    const r = await sweepOrphanedTopupCaptures();

    expect(r).toMatchObject({ recredited: 0, stillFailing: 1 });
  });

  it("a confirm throw counts as stillFailing", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockConfirm.mockRejectedValue(new Error("ledger down"));

    const r = await sweepOrphanedTopupCaptures();

    expect(r.stillFailing).toBe(1);
    expect(r.errors[0]).toContain("ledger down");
  });

  it("stops before the next confirm once its lease is lost; confirmed top-ups stay confirmed", async () => {
    mockFindMany.mockResolvedValue(
      [1, 2, 3, 4].map((n) => orphan({ clientIdempotencyKey: `we_${n}` })),
    );
    mockConfirm.mockImplementation(async (_db, { clientIdempotencyKey }) => {
      if (clientIdempotencyKey === "we_2") mockLease.controller.abort();
      return { confirmed: true, balanceAfter: 100000 };
    });

    const r = await sweepOrphanedTopupCaptures();

    expect(
      mockConfirm.mock.calls.map(([, t]) => t.clientIdempotencyKey),
    ).toEqual(["we_1", "we_2"]);
    expect(r).toMatchObject({ recredited: 2, stillFailing: 0 });
  });

  it("empty scan → no-op", async () => {
    mockFindMany.mockResolvedValue([]);
    const r = await sweepOrphanedTopupCaptures();
    expect(r).toMatchObject({ scanned: 0, recredited: 0 });
    expect(mockConfirm).not.toHaveBeenCalled();
  });
});
