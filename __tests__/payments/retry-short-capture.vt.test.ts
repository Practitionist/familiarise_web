/**
 * @vitest-environment node
 */

/**
 * A capture that funds no booking is auto-refunded; when the gateway captured
 * less than the order, the retry must ask for what was captured (still parked),
 * never the ordered amount the gateway would refuse.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockRefundBookingPayment = vi.hoisted(() => vi.fn());
const mockPaymentFindMany = vi.hoisted(() => vi.fn());
const mockPaymentFindUnique = vi.hoisted(() => vi.fn());
const mockLedgerEntryFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", async () => {
  const { memTable } = await vi.importActual<
    typeof import("../fixtures/mem-db.vt")
  >("../fixtures/mem-db.vt");
  // The row-failure findings recorded so far; the ledger a fresh process reads.
  const systemEvent = memTable([], "event");
  return {
    __esModule: true,
    default: {
      payment: {
        findMany: (...a: unknown[]) => mockPaymentFindMany(...a),
        findUnique: (...a: unknown[]) => mockPaymentFindUnique(...a),
        updateMany: vi.fn(async function () {
          return { count: 1 };
        }),
      },
      ledgerEntry: {
        findMany: (...a: unknown[]) => mockLedgerEntryFindMany(...a),
      },
      systemEvent,
      // The row-failure claim: one advisory lock, then a read and an insert on the transaction.
      $transaction: async (fn: (tx: unknown) => unknown) =>
        fn({ $executeRaw: async () => 1, systemEvent }),
    },
  };
});
const mockStampDisputeShares = vi.hoisted(() => vi.fn(async () => 0));
vi.mock("@/lib/payments/operations/dispute-share-follow-up", () => ({
  hasDisputeShareToStamp: async () => false,
  stampDisputeSharesAfterIncidents: (...a: unknown[]) =>
    mockStampDisputeShares(...(a as [])),
}));
vi.mock("@/lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) => mockRefundBookingPayment(...a),
}));
vi.mock("@/lib/payments/operations/refund", () => ({
  RefundValidationError: class extends Error {},
  RefundGatewayError: class extends Error {},
  findDedupedRefund: async () => null,
}));
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemError: vi.fn(),
  recordSystemErrorSafe: vi.fn(),
  recordSystemEvent: vi.fn(),
  insertSystemEventsTx: (
    tx: { systemEvent: { createMany: (a: unknown) => Promise<unknown> } },
    events: unknown[],
  ) => tx.systemEvent.createMany({ data: events }),
  emitSystemEventsTelemetry: () => {},
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
  reportSentryMessageDelivered: vi.fn(async () => "accepted"),
}));
vi.mock("@/lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));
vi.mock("@/lib/payments/webhooks/handlers", () => ({
  releaseBlockedBookingHold: vi.fn(),
  settleAutoRefundMarker: vi.fn(),
}));
vi.mock("@/lib/trials/cancellation", () => ({
  stampTrialEarningsOnCancel: vi.fn(),
}));

import { retryAutoRefunds } from "@/scripts/payments/retry-auto-refunds";
import { reportSentryMessageDelivered } from "@/lib/observability/report";
import prisma from "@/lib/prisma";

const parked = {
  id: "pay-short",
  description: "Auto-refund pending: capture amount 90000p ≠ expected 100000p",
  appointmentId: null,
  refunds: [],
};

beforeEach(() => {
  mockRefundBookingPayment.mockReset().mockResolvedValue({
    refundId: "rf-1",
    amountRefundedPaise: 90_000,
    status: "SUCCEEDED",
  });
  // The auto-refund cohort first, then the owed and aged cohorts (empty).
  mockPaymentFindMany
    .mockReset()
    .mockResolvedValueOnce([parked])
    .mockResolvedValue([]);
  mockPaymentFindUnique.mockReset().mockResolvedValue({
    amountPaise: 100_000,
    refunds: [],
    disputes: [],
  });
});

describe("auto-refund retry of a short capture", () => {
  it("asks for the captured paise still parked, not Payment.amount", async () => {
    mockLedgerEntryFindMany.mockResolvedValue([
      { direction: "CREDIT", amountPaise: 90_000 },
    ]);

    await retryAutoRefunds();

    expect(mockRefundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay-short", amountPaise: 90_000 }),
    );
  });

  it("settles without a refund call when the parked capture already went back", async () => {
    mockLedgerEntryFindMany.mockResolvedValue([
      { direction: "CREDIT", amountPaise: 90_000 },
      { direction: "DEBIT", amountPaise: 90_000 },
    ]);

    const result = await retryAutoRefunds();

    expect(mockRefundBookingPayment).not.toHaveBeenCalled();
    expect(result.settled).toBe(1);
  });

  it("refunds the full balance when nothing was parked", async () => {
    mockLedgerEntryFindMany.mockResolvedValue([]);

    await retryAutoRefunds();

    const input = mockRefundBookingPayment.mock.calls[0]?.[0] as {
      amountPaise?: number;
    };
    expect(input.amountPaise).toBeUndefined();
  });
});

describe("a refund row that keeps failing", () => {
  it("pages its failure once across three ticks and counts the two repeats", async () => {
    (prisma.systemEvent as unknown as { rows: unknown[] }).rows.length = 0;
    (reportSentryMessageDelivered as Mock).mockClear();
    mockLedgerEntryFindMany.mockRejectedValue(
      new Error("ledger read timed out"),
    );
    mockPaymentFindMany
      .mockReset()
      .mockImplementation(async (args: { where: { description?: unknown } }) =>
        args.where.description ? [parked] : [],
      );

    const runs = [
      await retryAutoRefunds(),
      await retryAutoRefunds(),
      await retryAutoRefunds(),
    ];

    expect(runs.map((r) => r.errors)).toEqual([1, 1, 1]);
    expect(reportSentryMessageDelivered).toHaveBeenCalledTimes(1);
    expect(runs.map((r) => r.repeatFailures)).toEqual([0, 1, 1]);
    expect(runs.reduce((sum, r) => sum + (r.repeatFailures ?? 0), 0)).toBe(2);
    // Reporting waits for the deadline-bound money work, the dispute shares included.
    expect(mockStampDisputeShares.mock.invocationCallOrder[0]).toBeLessThan(
      (reportSentryMessageDelivered as Mock).mock.invocationCallOrder[0],
    );
  });
});
