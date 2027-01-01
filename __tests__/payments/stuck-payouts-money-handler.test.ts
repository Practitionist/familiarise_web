/**
 * @vitest-environment node
 */

/**
 * PM-15 (part 2 — the canonical engine records money) — pins what the stuck-
 * payout reconciler now delegates to. The old inline flip set status=COMPLETED
 * + earnings PAID and stopped; the canonical handlePayoutWebhook additionally
 * records the TDS deduction and posts the payout ledger transaction (the
 * revenue/payable counters). This drives the REAL handler on a PROCESSING →
 * COMPLETED transition and asserts both happen — and that it's idempotent
 * against a duplicate (the live webhook racing the reconcile).
 *
 * Imported straight from payout-service (NOT the lib/payments/payouts index,
 * which pulls in the Stream graph).
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const recordTDSDeduction = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
const postLedgerTxn = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ created: true }),
);
const notifyPayoutProcessed = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);

vi.mock("@/lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: vi.fn(),
  stageRaisedClawback: vi.fn(),
}));
vi.mock("../../lib/payments/tax/tds-service", async () => ({
  __esModule: true,
  recordTDSDeduction: (...a: unknown[]) => recordTDSDeduction(...a),
  // #1582 E-P0-02 — the real IST helpers, so the period follows the clock.
  getIndianFinancialYear: (
    await vi.importActual<typeof import("../../lib/payments/tax/tds-service")>(
      "../../lib/payments/tax/tds-service",
    )
  ).getIndianFinancialYear,
  getIndianFYQuarter: (
    await vi.importActual<typeof import("../../lib/payments/tax/tds-service")>(
      "../../lib/payments/tax/tds-service",
    )
  ).getIndianFYQuarter,
  getFYDateRange: () => ({
    start: new Date(2026, 3, 1),
    end: new Date(2027, 2, 31),
  }),
  getCurrentFYCumulativePayments: vi.fn().mockResolvedValue(0),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
vi.mock("../../lib/payments/ledger/post", () => ({
  __esModule: true,
  postLedgerTxn: (...a: unknown[]) => postLedgerTxn(...a),
}));
vi.mock("../../lib/novu/service", () => ({
  __esModule: true,
  notifyPayoutProcessed: (...a: unknown[]) => notifyPayoutProcessed(...a),
}));
vi.mock("../../lib/url", () => ({
  getAppUrl: () => "http://localhost:3000",
}));
// payout-service imports these at module top — stub so the module loads under
// the test env. handlePayoutWebhook's COMPLETED path uses none of them.
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn().mockResolvedValue("tok"),
  releaseLock: vi.fn().mockResolvedValue(undefined),
}));

type Row = Record<string, unknown>;

const PAYOUT: Row = {
  id: "po_1",
  expertProfileId: "cprof_1",
  amountPaise: 100000,
  currency: "INR",
  status: "PROCESSING",
  tdsAmountPaise: 1000,
  tdsRateAppliedBps: 100,
  tdsFinancialYear: "2026-27",
  // #993 — a PROCESSING payout's earnings were staged READY→BATCHED at batch
  // creation; the COMPLETED webhook flips BATCHED→PAID.
  earnings: [{ id: "ce_1", payoutId: "po_1", status: "BATCHED" }],
};

let payoutRow: Row;

// The stub is built inside the hoisted vi.mock factory (which runs before any `const` below is
// initialised) and read back from the mocked module, so no `var` hoisting trick is needed.
type PrismaStub = {
  expertPayout: {
    findFirst: Mock;
    updateMany: Mock;
    update: Mock;
    aggregate: Mock;
  };
  expertEarnings: { updateMany: Mock; findMany: Mock };
  tDSRecord: { deleteMany: Mock };
  ledgerTransaction: { findMany: Mock };
  expertProfile: { findUnique: Mock };
  $transaction: (fn: (tx: unknown) => unknown) => unknown;
};

vi.mock("../../lib/prisma", () => {
  const prismaStub: PrismaStub = {
    expertPayout: {
      findFirst: vi.fn(async () => payoutRow),
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const notIn = (where.status as { notIn?: string[] })?.notIn;
        if (notIn && notIn.includes(payoutRow.status as string)) {
          return { count: 0 }; // already terminal — idempotent no-op
        }
        Object.assign(payoutRow, data);
        return { count: 1 };
      }),
      update: vi.fn(async () => payoutRow),
      aggregate: vi.fn(async function () {
        return { _sum: { amountPaise: 0 } };
      }),
    },
    expertEarnings: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      // The payout's earnings still owe all of it: no shortfall unless a case says so.
      findMany: vi.fn(async () => [
        { expertSharePaise: payoutRow.amountPaise, refundedSharePaise: 0 },
      ]),
    },
    tDSRecord: {
      deleteMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    ledgerTransaction: { findMany: vi.fn(async () => []) },
    expertProfile: {
      findUnique: vi.fn(async function () {
        return { userId: "user_1" };
      }),
    },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prismaStub),
  };
  return { __esModule: true, default: prismaStub };
});

import { handlePayoutWebhook } from "../../lib/payments/payouts/payout-service";

const prismaStub = await vi.hoisted(
  async () =>
    ((await import("../../lib/prisma")) as unknown as { default: PrismaStub })
      .default,
);

beforeEach(() => {
  vi.clearAllMocks();
  payoutRow = {
    ...PAYOUT,
    earnings: [{ id: "ce_1", payoutId: "po_1", status: "BATCHED" }],
  };
});

describe("PM-15 — handlePayoutWebhook records TDS + ledger on COMPLETED", () => {
  it("records the TDS deduction and posts the payout ledger txn (revenue counters)", async () => {
    await handlePayoutWebhook("RAZORPAY", "pout_live_1", "COMPLETED");

    // TDS recorded — the inline reconciler flip never did this.
    expect(recordTDSDeduction).toHaveBeenCalledTimes(1);
    expect(recordTDSDeduction.mock.calls[0][0]).toMatchObject({
      payoutId: "po_1",
      tdsSection: "194O",
      tdsAmountPaise: 1000,
    });

    // Payout ledger transaction posted — the revenue/payable counters that
    // drifted when the old path skipped the canonical handler.
    expect(postLedgerTxn).toHaveBeenCalledTimes(1);
    expect(postLedgerTxn.mock.calls[0][1]).toMatchObject({
      kind: "PAYOUT",
      idempotencyKey: "payout:po_1",
    });

    // Canonical state landed: COMPLETED + earnings BATCHED→PAID. #993 — the PAID
    // flip is CAS-guarded on the BATCHED from-state (staged at batch creation),
    // so only genuinely-batched earnings settle at completion.
    expect(payoutRow.status).toBe("COMPLETED");
    expect(prismaStub.expertEarnings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { payoutId: "po_1", status: "BATCHED" },
        data: expect.objectContaining({ status: "PAID" }),
      }),
    );
  });

  it("a payout with no submission stamp dates the TDS period at the completion instant", async () => {
    // Batched in late March (FY 2025-26), settled on 5 April: the record must
    // file FY 2026-27 Q1, and both halves must come from the same instant.
    payoutRow.tdsFinancialYear = "2025-26";
    vi.useFakeTimers({ now: new Date("2026-04-05T06:00:00.000Z") });
    try {
      await handlePayoutWebhook("RAZORPAY", "pout_live_1", "COMPLETED");
    } finally {
      vi.useRealTimers();
    }

    expect(recordTDSDeduction).toHaveBeenCalledTimes(1);
    expect(recordTDSDeduction.mock.calls[0][0]).toMatchObject({
      financialYear: "2026-27",
      quarter: 1,
    });
    // The rewrite spares the refund cascade's reversal rows.
    expect(prismaStub.tDSRecord.deleteMany).toHaveBeenCalledWith({
      where: { payoutId: "po_1", isReversal: false },
    });
    expect(payoutRow.tdsFinancialYear).toBe("2025-26");
  });

  it("files the TDS record under the first submission's year and quarter, not the completion clock", async () => {
    // Submitted on 31 March (FY 2025-26, Q4), confirmed by the bank on 1 April.
    payoutRow.tdsDeductedAt = new Date("2026-03-31T10:00:00.000Z");
    vi.useFakeTimers({ now: new Date("2026-04-01T06:00:00.000Z") });
    try {
      await handlePayoutWebhook("RAZORPAY", "pout_live_1", "COMPLETED");
    } finally {
      vi.useRealTimers();
    }

    expect(recordTDSDeduction).toHaveBeenCalledTimes(1);
    expect(recordTDSDeduction.mock.calls[0][0]).toMatchObject({
      financialYear: "2025-26",
      quarter: 4,
    });
  });

  it("counts an earlier payout toward the year its TDS was deducted in, not the year the bank confirmed it", async () => {
    // An earlier payout was submitted on 31 March (FY 2025-26) and confirmed on 1 April.
    const earlier = {
      amountPaise: 70_000,
      tdsDeductedAt: new Date("2026-03-31T10:00:00.000Z"),
      processedAt: new Date("2026-04-01T06:00:00.000Z"),
    };
    type Window = { gte: Date; lt: Date };
    type Where = {
      OR?: Where[];
      tdsDeductedAt?: Window | null;
      processedAt?: Window;
    };
    const within = (d: Date, w: Window) => d >= w.gte && d < w.lt;
    const counts = (where: Where): boolean => {
      if (where.OR) return where.OR.some(counts);
      if (where.tdsDeductedAt === null) return false;
      if (where.tdsDeductedAt) {
        return within(earlier.tdsDeductedAt, where.tdsDeductedAt);
      }
      return (
        !where.processedAt || within(earlier.processedAt, where.processedAt)
      );
    };
    prismaStub.expertPayout.aggregate.mockImplementationOnce(async function ({
      where,
    }: {
      where: Where;
    }) {
      return {
        _sum: { amountPaise: counts(where) ? earlier.amountPaise : 0 },
      };
    });
    // This payout is submitted and confirmed in April (FY 2026-27).
    payoutRow.tdsDeductedAt = new Date("2026-04-02T10:00:00.000Z");
    vi.useFakeTimers({ now: new Date("2026-04-03T06:00:00.000Z") });
    try {
      await handlePayoutWebhook("RAZORPAY", "pout_live_1", "COMPLETED");
    } finally {
      vi.useRealTimers();
    }

    expect(recordTDSDeduction).toHaveBeenCalledTimes(1);
    expect(recordTDSDeduction.mock.calls[0][0]).toMatchObject({
      financialYear: "2026-27",
      cumulativeAmountCreditedPaise: payoutRow.amountPaise,
    });
  });

  it("idempotent: an already-COMPLETED payout records no new TDS/ledger", async () => {
    payoutRow.status = "COMPLETED";

    await handlePayoutWebhook("RAZORPAY", "pout_live_1", "COMPLETED");

    // The claim matched zero rows (notIn COMPLETED) ⇒ no second money write.
    expect(recordTDSDeduction).not.toHaveBeenCalled();
    expect(postLedgerTxn).not.toHaveBeenCalled();
  });

  it("accrues clawbackAmountPaise and logs PAYOUT_COMPLETION_EARNINGS_SHORTFALL when a late refund cascaded in-flight (#1898)", async () => {
    payoutRow.earnings = [
      {
        id: "ce_1",
        payoutId: "po_1",
        status: "BATCHED",
        expertSharePaise: 100000,
        refundedSharePaise: 0,
      },
    ];
    prismaStub.expertEarnings.findMany.mockResolvedValueOnce([
      { expertSharePaise: 100000, refundedSharePaise: 25000 },
    ]);
    const systemEventCreate = vi.fn().mockResolvedValue({ id: "se_1898" });
    (prismaStub as Record<string, unknown>).systemEvent = {
      create: systemEventCreate,
    };

    try {
      await handlePayoutWebhook("RAZORPAY", "pout_live_1", "COMPLETED");

      expect(prismaStub.expertEarnings.findMany).toHaveBeenCalledWith({
        where: { payoutId: "po_1" },
        select: { expertSharePaise: true, refundedSharePaise: true },
      });
      expect(prismaStub.expertPayout.update).toHaveBeenCalledWith({
        where: { id: "po_1" },
        data: { clawbackAmountPaise: { increment: 25000 } },
      });
      expect(systemEventCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            category: "PAYOUT",
            severity: "WARN",
            message: expect.stringContaining(
              "PAYOUT_COMPLETION_EARNINGS_SHORTFALL",
            ),
          }),
        }),
      );
    } finally {
      delete (prismaStub as Record<string, unknown>).systemEvent;
    }
  });
});
