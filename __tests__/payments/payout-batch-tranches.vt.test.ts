/**
 * @vitest-environment node
 */

/**
 * #1766 — the payout pipeline is unchanged by per-cycle earnings: batching
 * selects READY rows only, so three matured tranches of one subscription
 * payment ride into ONE payout, net of anything already refunded, while an
 * undelivered tranche (still PENDING with a NULL hold) stays out of it. TDS
 * is computed on the payout sum at disbursement, never per tranche.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const CONSULTANT = vi.hoisted(() => "cp-1");

const tranches = vi.hoisted(() => [
  {
    id: "t0",
    status: "READY",
    expertSharePaise: 30_000,
    refundedSharePaise: 0,
  },
  {
    id: "t1",
    status: "READY",
    expertSharePaise: 30_000,
    refundedSharePaise: 0,
  },
  {
    id: "t2",
    status: "READY",
    expertSharePaise: 30_000,
    refundedSharePaise: 10_000,
  },
  {
    id: "t3",
    status: "PENDING",
    expertSharePaise: 30_000,
    refundedSharePaise: 0,
  },
]);

const readyOnly = vi.hoisted(
  () => (where: { status: string; payoutId: null }) =>
    tranches.filter((t) => t.status === where.status),
);

const mockPayoutCreate = vi.hoisted(() => vi.fn());
const mockEarningsUpdateMany = vi.hoisted(() => vi.fn());

vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open.vt")>(
      "../fixtures/payout-locks-open.vt",
    )
  ).payoutLocksOpen(),
);
vi.mock("../../lib/prisma", async () => {
  const controls = await vi.importActual<
    typeof import("../fixtures/payout-controls-open")
  >("../fixtures/payout-controls-open");
  const platformPayoutConfig = {
    findUnique: async () => controls.OPEN_CONTROLS_ROW,
  };
  const expertProfile = {
    findUnique: vi.fn().mockResolvedValue({
      msmeStatus: "NONE",
      writtenAgreementWithFamiliarise: false,
      payoutsPausedAt: null,
    }),
  };
  const tx = {
    platformPayoutConfig,
    expertProfile,
    payoutAccount: {
      findFirst: async () => ({
        id: "pa-1",
        provider: "RAZORPAY",
        accountType: "BANK_ACCOUNT",
      }),
    },
    expertEarnings: {
      findMany: vi.fn(
        async ({ where }: { where: { status: string; payoutId: null } }) =>
          readyOnly(where),
      ),
      updateMany: (...a: unknown[]) => mockEarningsUpdateMany(...a),
    },
    expertPayout: {
      aggregate: async () => controls.TRUSTED_EXPERT_PAYOUTS,
      create: (...a: unknown[]) => mockPayoutCreate(...a),
    },
    ledgerTransaction: { findMany: vi.fn(async () => []) },
    ledgerEntry: { groupBy: vi.fn(async () => []) },
  };
  return {
    __esModule: true,
    default: {
      platformPayoutConfig,
      expertEarnings: {
        groupBy: vi.fn(
          async ({ where }: { where: { status: string; payoutId: null } }) => {
            const rows = readyOnly(where);
            return rows.length
              ? [
                  {
                    expertProfileId: CONSULTANT,
                    _sum: {
                      expertSharePaise: rows.reduce(
                        (s, r) => s + r.expertSharePaise,
                        0,
                      ),
                    },
                  },
                ]
              : [];
          },
        ),
      },
      payoutAccount: {
        findFirst: vi.fn().mockResolvedValue({
          id: "pa-1",
          provider: "RAZORPAY",
          accountType: "BANK_ACCOUNT",
        }),
      },
      expertProfile,
      $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
    },
  };
});
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn().mockResolvedValue("tok"),
  releaseLock: vi.fn().mockResolvedValue(undefined),
  isMockRedis: vi.fn().mockReturnValue(false),
  checkRedisHealth: vi.fn().mockResolvedValue(true),
  isRedisCircuitOpen: vi.fn().mockReturnValue(false),
}));
vi.mock("../../lib/payments/payouts/balance-preflight", () => ({
  assertPayoutBalance: vi.fn().mockResolvedValue({ ok: true }),
}));
vi.mock("../../lib/payments/tax/tds-service", () => ({
  getCurrentFYCumulativePayments: vi.fn().mockResolvedValue(0),
  getFYDateRange: vi.fn(),
  getIndianFinancialYear: vi.fn().mockReturnValue("2026-27"),
  recordTDSDeduction: vi.fn(),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
vi.mock("../../lib/novu/service", () => ({
  notifyPayoutProcessed: vi.fn(),
}));

import { createPayoutBatch } from "../../lib/payments/payouts/payout-service";

beforeEach(() => {
  vi.clearAllMocks();
  mockPayoutCreate.mockImplementation(async function ({
    data,
  }: {
    data: unknown;
  }) {
    return {
      id: "payout-1",
      ...(data as object),
    };
  });
  mockEarningsUpdateMany.mockResolvedValue({ count: 3 });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

it("three READY tranches of one payment batch as one payout, net of the refunded share; the unstamped tranche stays out", async () => {
  await createPayoutBatch();

  expect(mockPayoutCreate).toHaveBeenCalledTimes(1);
  const { data } = mockPayoutCreate.mock.calls[0][0] as {
    data: { amountPaise: number; expertProfileId: string };
  };
  expect(data.expertProfileId).toBe(CONSULTANT);
  expect(data.amountPaise).toBe(30_000 + 30_000 + 20_000);

  expect(mockEarningsUpdateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: { in: ["t0", "t1", "t2"] },
        status: "READY",
        payoutId: null,
      }),
      data: { payoutId: "payout-1", status: "BATCHED" },
    }),
  );
});
