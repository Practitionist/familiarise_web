/**
 * @jest-environment node
 */

/**
 * The captured-but-uncredited wallet top-up sweep credits only the payment and
 * amount Razorpay captured; a mismatch is parked, audited and never credited.
 */
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    walletTopUp: { findMany: jest.fn(), updateMany: jest.fn() },
    billingAccount: { findUnique: jest.fn() },
    orgAuditLog: { create: jest.fn().mockResolvedValue({}) },
  },
}));
jest.mock("../../lib/api/organizations/wallet", () => ({
  confirmTopUp: jest.fn(),
  parseMintedOrderId: jest.requireActual("../../lib/api/organizations/wallet")
    .parseMintedOrderId,
}));
jest.mock("../../lib/payments/core/razorpay", () => ({
  readRazorpayOrderHolding: jest.fn(),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));

// Pass the lock through so these tests exercise the sweep, not the lock.
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: jest.fn((_job: string, _opts: unknown, fn: () => unknown) =>
    fn(),
  ),
  CronLockHeldError: class CronLockHeldError extends Error {},
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
}));

import prisma from "../../lib/prisma";
import { confirmTopUp } from "../../lib/api/organizations/wallet";
import { readRazorpayOrderHolding } from "../../lib/payments/core/razorpay";
import { reportSentryError } from "../../lib/observability/report";
import { sweepOrphanedTopupCaptures } from "../../scripts/cleanup/sweep-orphaned-topup-captures";

const db = prisma as unknown as {
  walletTopUp: { findMany: jest.Mock; updateMany: jest.Mock };
  billingAccount: { findUnique: jest.Mock };
  orgAuditLog: { create: jest.Mock };
};
const mockFindMany = db.walletTopUp.findMany;
const mockUpdateMany = db.walletTopUp.updateMany;
const mockAudit = db.orgAuditLog.create;
const mockConfirm = confirmTopUp as jest.Mock;
const mockHolding = readRazorpayOrderHolding as jest.Mock;
const mockReport = reportSentryError as jest.Mock;

const NOTES = "Top-up initiated by membership m1; razorpay_order=order_A1";
const PARK_NOTE = "capture amount mismatch, parked";

const orphan = (o: Record<string, unknown> = {}) => ({
  id: "wt_1",
  billingAccountId: "ba_1",
  notes: NOTES,
  providerOrderId: "we_1",
  providerPaymentId: "pay_1",
  amountPaise: 50000,
  ...o,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockHolding.mockResolvedValue({
    kind: "captured",
    paymentId: "pay_1",
    amountPaise: 50000,
  });
  mockAudit.mockResolvedValue({});
  db.billingAccount.findUnique.mockResolvedValue({ ownerOrgId: "org_1" });
});

describe("sweepOrphanedTopupCaptures", () => {
  it("credits a capture of the recorded payment at the captured amount", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 100000 });

    const r = await sweepOrphanedTopupCaptures({ graceMinutes: 5 });

    expect(r).toMatchObject({
      scanned: 1,
      recredited: 1,
      stillFailing: 0,
      parked: 0,
    });
    expect(mockHolding).toHaveBeenCalledWith("order_A1", expect.any(Number));
    expect(mockConfirm).toHaveBeenCalledWith(expect.anything(), {
      providerOrderId: "we_1",
      providerPaymentId: "pay_1",
      amountPaise: 50000,
    });
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
    // PENDING or FAILED, captured (the range excludes null), paid id, not parked.
    const where = mockFindMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ["PENDING", "FAILED"] });
    expect(where.providerPaymentId).toEqual({ not: null });
    expect(where.capturedAt).toHaveProperty("lt");
    expect(where.OR).toEqual([
      { notes: null },
      { NOT: { notes: { contains: PARK_NOTE } } },
    ]);
  });

  it("already-CONFIRMED (confirmed=false) is not counted as recredited", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockConfirm.mockResolvedValue({ confirmed: false });

    const r = await sweepOrphanedTopupCaptures();

    expect(r.recredited).toBe(0);
    expect(r.stillFailing).toBe(0);
  });

  it("a confirm throw counts as stillFailing", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockConfirm.mockRejectedValue(new Error("ledger down"));

    const r = await sweepOrphanedTopupCaptures();

    expect(r.stillFailing).toBe(1);
    expect(r.errors[0]).toContain("ledger down");
  });

  it("empty scan → no-op", async () => {
    mockFindMany.mockResolvedValue([]);
    const r = await sweepOrphanedTopupCaptures();
    expect(r).toMatchObject({ scanned: 0, recredited: 0 });
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it("parks a capture whose amount differs from the authorised one and never credits it", async () => {
    mockFindMany.mockResolvedValue([orphan({ amountPaise: 100000 })]);
    mockHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_1",
      amountPaise: 80000,
    });
    mockUpdateMany.mockResolvedValue({ count: 1 });
    mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 100000 });

    const r = await sweepOrphanedTopupCaptures();

    expect(mockConfirm).not.toHaveBeenCalled();
    expect(r).toMatchObject({ parked: 1, recredited: 0, stillFailing: 0 });
    const park = mockUpdateMany.mock.calls[0][0];
    expect(park.where).toEqual({
      id: "wt_1",
      status: { in: ["PENDING", "FAILED"] },
      providerPaymentId: "pay_1",
      notes: NOTES,
    });
    expect(park.data.notes).toContain(PARK_NOTE);
    expect(park.data.notes).toContain("80000");
    expect(park.data.notes).toMatch(/as pay_1 at \d{4}-\d{2}-\d{2}T/);
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][0].data).toMatchObject({
      organizationId: "org_1",
      category: "WALLET",
      action: "WALLET_TOPUP",
      details: { gatewayAmountPaise: 80000 },
    });
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(r.errors[0]).toContain("we_1");
  });

  it("two mismatches in one run send one Sentry report", async () => {
    mockFindMany.mockResolvedValue([
      orphan({ amountPaise: 100000 }),
      orphan({
        id: "wt_2",
        providerOrderId: "we_2",
        providerPaymentId: "pay_2",
        amountPaise: 100000,
        notes: "razorpay_order=order_B2",
      }),
    ]);
    mockHolding
      .mockResolvedValueOnce({
        kind: "captured",
        paymentId: "pay_1",
        amountPaise: 80000,
      })
      .mockResolvedValueOnce({
        kind: "captured",
        paymentId: "pay_2",
        amountPaise: 70000,
      });
    mockUpdateMany.mockResolvedValue({ count: 1 });

    const r = await sweepOrphanedTopupCaptures();

    expect(r.parked).toBe(2);
    expect(mockAudit).toHaveBeenCalledTimes(2);
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the account lookup", "findUnique"],
    ["the audit insert", "create"],
  ])(
    "a parked row whose audit step fails at %s still counts as parked and reaches the one Sentry report",
    async (_label, step) => {
      mockFindMany.mockResolvedValue([orphan({ amountPaise: 100000 })]);
      mockHolding.mockResolvedValue({
        kind: "captured",
        paymentId: "pay_1",
        amountPaise: 80000,
      });
      mockUpdateMany.mockResolvedValue({ count: 1 });
      (step === "findUnique"
        ? db.billingAccount.findUnique
        : mockAudit
      ).mockRejectedValue(new Error("db blip"));

      const r = await sweepOrphanedTopupCaptures();

      expect(r).toMatchObject({ parked: 1, stillFailing: 0, recredited: 0 });
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(mockReport).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockReport.mock.calls[0][1].extra)).toContain(
        "db blip",
      );
    },
  );

  it("a lost park compare-and-set counts as stillFailing and reports nothing", async () => {
    mockFindMany.mockResolvedValue([orphan({ amountPaise: 100000 })]);
    mockHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_1",
      amountPaise: 80000,
    });
    mockUpdateMany.mockResolvedValue({ count: 0 });

    const r = await sweepOrphanedTopupCaptures();

    expect(r).toMatchObject({ stillFailing: 1, parked: 0, recredited: 0 });
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockReport).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it("a gateway read that times out inside the run's budget is retried next run, never parked", async () => {
    mockFindMany.mockResolvedValue([orphan({ amountPaise: 100000 })]);
    mockHolding.mockRejectedValue(
      new Error("Razorpay orders.fetchPayments timed out after 16000ms"),
    );
    mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 100000 });

    const r = await sweepOrphanedTopupCaptures({ startedAt: Date.now() });

    const timeoutMs = mockHolding.mock.calls[0][1];
    expect(timeoutMs).toBeGreaterThanOrEqual(1);
    expect(timeoutMs).toBeLessThanOrEqual(16_000);
    expect(r).toMatchObject({ stillFailing: 1, recredited: 0, parked: 0 });
    expect(r.errors[0]).toContain("timed out");
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("stops starting rows at the run's start deadline and leaves the rest untouched for the next run", async () => {
    let clock = 1_000_000_000_000;
    const now = jest.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      mockFindMany.mockResolvedValue([
        orphan(),
        orphan({
          id: "wt_2",
          providerOrderId: "we_2",
          providerPaymentId: "pay_2",
          notes: "razorpay_order=order_B2",
        }),
      ]);
      mockHolding.mockImplementation(async () => {
        clock += 17_000;
        return { kind: "captured", paymentId: "pay_1", amountPaise: 50000 };
      });
      mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 100000 });

      const r = await sweepOrphanedTopupCaptures({ startedAt: clock });

      expect(mockHolding).toHaveBeenCalledTimes(1);
      expect(mockHolding).toHaveBeenCalledWith("order_A1", 16_000);
      expect(mockConfirm).toHaveBeenCalledTimes(1);
      expect(mockUpdateMany).not.toHaveBeenCalled();
      // Only the row it started counts as scanned.
      expect(r).toMatchObject({ scanned: 1, recredited: 1, stillFailing: 0 });
      expect(mockFindMany.mock.calls[0][0].take).toBe(25);
    } finally {
      now.mockRestore();
    }
  });

  it("starts no row with too little time left for a gateway read, so the run is not a partial failure", async () => {
    let clock = 1_000_000_000_000;
    const now = jest.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      mockFindMany.mockResolvedValue([orphan()]);
      mockHolding.mockImplementation(async () => {
        clock += 2_000;
        throw new Error("Razorpay orders.fetchPayments timed out after 2000ms");
      });

      // 2 s left before the 16 s start deadline.
      const r = await sweepOrphanedTopupCaptures({ startedAt: clock - 14_000 });

      expect(mockHolding).not.toHaveBeenCalled();
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(mockUpdateMany).not.toHaveBeenCalled();
      expect(r).toMatchObject({
        scanned: 0,
        recredited: 0,
        stillFailing: 0,
        parked: 0,
        errors: [],
      });
    } finally {
      now.mockRestore();
    }
  });

  it.each([{ kind: "empty", onlyFailed: false }, { kind: "live" }])(
    "an order holding no capture (%o) is never credited",
    async (holding) => {
      mockFindMany.mockResolvedValue([orphan()]);
      mockHolding.mockResolvedValue(holding);
      mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 100000 });

      const r = await sweepOrphanedTopupCaptures();

      expect(r).toMatchObject({ stillFailing: 1, recredited: 0, parked: 0 });
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(mockUpdateMany).not.toHaveBeenCalled();
    },
  );

  it("a capture of a different payment is never credited", async () => {
    mockFindMany.mockResolvedValue([orphan()]);
    mockHolding.mockResolvedValue({
      kind: "captured",
      paymentId: "pay_OTHER",
      amountPaise: 50000,
    });
    mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 100000 });

    const r = await sweepOrphanedTopupCaptures();

    expect(r).toMatchObject({ stillFailing: 1, recredited: 0, parked: 0 });
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it("a row with no minted order id is never read or credited", async () => {
    mockFindMany.mockResolvedValue([orphan({ notes: null })]);
    mockConfirm.mockResolvedValue({ confirmed: true, balanceAfter: 100000 });

    const r = await sweepOrphanedTopupCaptures();

    expect(r).toMatchObject({ stillFailing: 1, recredited: 0, parked: 0 });
    expect(mockHolding).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
  });
});
