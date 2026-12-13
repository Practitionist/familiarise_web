/**
 * @jest-environment node
 */

/**
 * #1766 — the payout pipeline is unchanged by per-cycle earnings: batching
 * selects READY rows only, so three matured tranches of one subscription
 * payment ride into ONE payout, net of anything already refunded, while an
 * undelivered tranche (still PENDING with a NULL hold) stays out of it. TDS
 * is computed on the payout sum at disbursement, never per tranche.
 */

const CONSULTANT = "cp-1";

const tranches = [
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
];

const readyOnly = (where: { status: string; payoutId: null }) =>
  tranches.filter((t) => t.status === where.status);

const mockPayoutCreate = jest.fn();
const mockEarningsUpdateMany = jest.fn();

jest.mock("../../lib/payments/payouts/payout-controls", () =>
  jest.requireActual("../fixtures/payout-locks-open").payoutLocksOpen(),
);
jest.mock("../../lib/prisma", () => {
  const controls = jest.requireActual("../fixtures/payout-controls-open");
  const platformPayoutConfig = {
    findUnique: async () => controls.OPEN_CONTROLS_ROW,
  };
  const expertProfile = {
    findUnique: jest.fn().mockResolvedValue({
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
      findMany: jest.fn(
        async ({ where }: { where: { status: string; payoutId: null } }) =>
          readyOnly(where),
      ),
      updateMany: (...a: unknown[]) => mockEarningsUpdateMany(...a),
    },
    expertPayout: {
      aggregate: async () => controls.TRUSTED_EXPERT_PAYOUTS,
      create: (...a: unknown[]) => mockPayoutCreate(...a),
    },
    ledgerTransaction: { findMany: jest.fn(async () => []) },
    ledgerEntry: { groupBy: jest.fn(async () => []) },
  };
  return {
    __esModule: true,
    default: {
      platformPayoutConfig,
      expertEarnings: {
        groupBy: jest.fn(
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
        findFirst: jest.fn().mockResolvedValue({
          id: "pa-1",
          provider: "RAZORPAY",
          accountType: "BANK_ACCOUNT",
        }),
      },
      expertProfile,
      $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
    },
  };
});
jest.mock("../../lib/redis", () => ({
  acquireLock: jest.fn().mockResolvedValue("tok"),
  releaseLock: jest.fn().mockResolvedValue(undefined),
  isMockRedis: jest.fn().mockReturnValue(false),
  checkRedisHealth: jest.fn().mockResolvedValue(true),
  isRedisCircuitOpen: jest.fn().mockReturnValue(false),
}));
jest.mock("../../lib/payments/payouts/balance-preflight", () => ({
  assertPayoutBalance: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock("../../lib/payments/tax/tds-service", () => ({
  getCurrentFYCumulativePayments: jest.fn().mockResolvedValue(0),
  getFYDateRange: jest.fn(),
  getIndianFinancialYear: jest.fn().mockReturnValue("2026-27"),
  recordTDSDeduction: jest.fn(),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
jest.mock("../../lib/novu/service", () => ({
  notifyPayoutProcessed: jest.fn(),
}));

import { createPayoutBatch } from "../../lib/payments/payouts/payout-service";

beforeEach(() => {
  jest.clearAllMocks();
  mockPayoutCreate.mockImplementation(async ({ data }: { data: unknown }) => ({
    id: "payout-1",
    ...(data as object),
  }));
  mockEarningsUpdateMany.mockResolvedValue({ count: 3 });
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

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
