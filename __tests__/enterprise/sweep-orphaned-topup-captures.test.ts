/**
 * @vitest-environment node
 */

/**
 * #785 (task #23) — captured-but-uncredited wallet top-up reconciler. Re-runs the
 * idempotent confirmTopUp for top-ups whose confirm/ledger post rolled back
 * (capturedAt + gatewayPaymentId set outside the tx, still PENDING or FAILED). Pins the
 * query shape + the recredit/already-confirmed/failure accounting.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    walletTopUp: {
      findMany: vi.fn(),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    $executeRaw: vi.fn(async () => 1),
  },
}));
vi.mock("../../lib/api/organizations/wallet", () => ({
  confirmTopUp: vi.fn(),
}));
/** The recorded payment as Razorpay reports it: by default the top-up's own ₹500 capture. */
const mockReadCapture = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay", () => ({
  readRazorpayPaymentCapture: (...a: unknown[]) => mockReadCapture(...a),
}));
const mockReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReport(...a),
}));

// #476 — the sweep cores are now wrapped in withCronLock; pass through so
// these unit tests exercise the sweep logic, not the lock (covered in
// with-cron-lock.test.ts).
const mockLease = vi.hoisted(() => ({ controller: new AbortController() }));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: vi.fn(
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

const mockFindMany = (prisma as unknown as { walletTopUp: { findMany: Mock } })
  .walletTopUp.findMany;
const mockConfirm = confirmTopUp as Mock;

const orphan = (o: Record<string, unknown> = {}) => ({
  clientIdempotencyKey: "we_1",
  gatewayOrderId: "order_1",
  gatewayPaymentId: "pay_1",
  amountPaise: 50000,
  ...o,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockLease.controller = new AbortController();
  mockReadCapture.mockResolvedValue({
    status: "captured",
    amountPaise: 50000,
    orderId: "order_1",
  });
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
    // No age limit: a capture stays owed until it is credited or refunded.
    expect(where.capturedAt).not.toHaveProperty("gte");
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

describe("a capture is credited only as Razorpay recorded it", () => {
  it("credits the amount Razorpay captured on the top-up's own order", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 50000 });

    const r = await sweepOrphanedTopupCaptures();

    expect(mockReadCapture).toHaveBeenCalledWith("pay_1", expect.any(Number));
    expect(r).toMatchObject({ recredited: 1, mismatched: 0 });
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("never credits a ₹500 top-up whose payment captured ₹50, and lists every mismatch in one alert", async () => {
    mockFindMany.mockResolvedValue([
      orphan(),
      orphan({ clientIdempotencyKey: "we_2", gatewayOrderId: "order_2" }),
      orphan({ clientIdempotencyKey: "we_3", gatewayOrderId: null }),
    ]);
    mockReadCapture
      .mockResolvedValueOnce({
        status: "captured",
        amountPaise: 5000,
        orderId: "order_1",
      })
      .mockResolvedValueOnce({
        status: "captured",
        amountPaise: 50000,
        orderId: "order_other",
      })
      .mockResolvedValueOnce({
        status: "captured",
        amountPaise: 50000,
        orderId: "order_3",
      });

    const r = await sweepOrphanedTopupCaptures();

    expect(mockConfirm).not.toHaveBeenCalled();
    expect(r).toMatchObject({ recredited: 0, mismatched: 3 });
    expect(mockReport).toHaveBeenCalledTimes(1);
    const [, opts] = mockReport.mock.calls[0];
    expect(opts.extra.mismatches).toEqual([
      expect.stringContaining("we_1"),
      expect.stringContaining("we_2"),
      expect.stringContaining("we_3"),
    ]);
  });

  it("books a late capture Razorpay now reports as refunded, so its card refund is recorded", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockReadCapture.mockResolvedValue({
      status: "refunded",
      amountPaise: 50000,
      orderId: "order_1",
    });
    mockConfirm.mockResolvedValue({
      confirmed: false,
      lateCaptureRefund: { reason: "ACCOUNT_CLOSED", refundIssued: true },
    });

    const r = await sweepOrphanedTopupCaptures();

    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ stillFailing: 0, mismatched: 0 });
  });

  it("retries a top-up whose payment Razorpay cannot read, without crediting it", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockReadCapture.mockRejectedValue(new Error("gateway timeout"));

    const r = await sweepOrphanedTopupCaptures();

    expect(mockConfirm).not.toHaveBeenCalled();
    expect(r).toMatchObject({ stillFailing: 1, mismatched: 0 });
  });

  it("reads the least recently read rows first and stamps each one it starts, so mismatches rotate", async () => {
    mockFindMany.mockResolvedValue([
      orphan({ id: "row_1" }),
      orphan({ id: "row_2", clientIdempotencyKey: "we_2" }),
    ]);
    mockReadCapture.mockResolvedValue({
      status: "captured",
      amountPaise: 5000,
      orderId: "order_1",
    });

    await sweepOrphanedTopupCaptures();

    expect(mockFindMany.mock.calls[0][0].orderBy).toEqual([
      { lastReconciledAt: { sort: "asc", nulls: "first" } },
      { id: "asc" },
    ]);
    const stamped = (
      prisma as unknown as { $executeRaw: Mock }
    ).$executeRaw.mock.calls.map((call) => call.slice(1));
    expect(stamped).toEqual([["row_1"], ["row_2"]]);
  });

  it("counts a cursor it could not move, so a run that credited everything still answers as needing attention", async () => {
    mockFindMany.mockResolvedValue([orphan({ id: "row_1" })]);
    mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 50000 });
    (
      prisma as unknown as { $executeRaw: Mock }
    ).$executeRaw.mockRejectedValueOnce(new Error("connection reset"));

    const r = await sweepOrphanedTopupCaptures();

    expect(r).toMatchObject({ recredited: 1, cursorFailures: 1 });
  });
});

describe("a mismatch Razorpay reports refunded in full", () => {
  const mockUpdateMany = (
    prisma as unknown as { walletTopUp: { updateMany: Mock } }
  ).walletTopUp.updateMany;

  it("is closed once, never credited, and noted in the run's one alert", async () => {
    mockFindMany.mockResolvedValue([orphan({ id: "row_1" })]);
    mockReadCapture.mockResolvedValue({
      status: "refunded",
      amountPaise: 5000,
      orderId: "order_1",
    });

    const r = await sweepOrphanedTopupCaptures();

    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "row_1",
        status: { in: ["PENDING", "FAILED"] },
        gatewayPaymentId: "pay_1",
        captureRefundedAt: null,
      },
      data: { captureRefundedAt: expect.any(Date) },
    });
    expect(r).toMatchObject({ closed: 1, mismatched: 0, recredited: 0 });
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0][1].extra.closed).toEqual([
      expect.stringContaining("we_1"),
    ]);
  });

  it("is never read again", async () => {
    mockFindMany.mockResolvedValue([]);
    await sweepOrphanedTopupCaptures();
    expect(mockFindMany.mock.calls[0][0].where.captureRefundedAt).toBeNull();
  });
});
