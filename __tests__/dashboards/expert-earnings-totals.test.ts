/**
 * @vitest-environment node
 */

/**
 * #1675 PR-Y review round — the Paid-out tile is Σ over COMPLETED payouts of
 * `netAmountPaise ?? amount − tdsAmountPaise`, never `_sum(netAmountPaise)`: the failure
 * and reversal paths null `netAmountPaise`, and a payout completed after a failed
 * attempt would otherwise vanish from the tile while its row shows the net.
 */

import { expect, it, vi, type Mock } from "vitest";
import prisma from "@/lib/prisma";
import {
  buildExpertEarningsPayload,
  readAttributionAndRepeatStats,
} from "@/lib/data/expert-earnings-analytics";
import { getExpertEarnings } from "@/lib/payments/payouts";
import { getExpertPayouts } from "@/lib/payments/payouts/payout-service";
import { clawbackRecoveredByPayout } from "@/lib/payments/payouts/clawback-recovery";

vi.mock("server-only", () => ({}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: vi.fn(),
    expertEarnings: { groupBy: vi.fn(), findFirst: vi.fn(async () => null) },
    expertPayout: { findMany: vi.fn() },
    ledgerTransaction: { findMany: vi.fn().mockResolvedValue([]) },
    ledgerEntry: { findMany: vi.fn().mockResolvedValue([]) },
    platformPayoutConfig: { findUnique: vi.fn().mockResolvedValue(null) },
    expertProfile: {
      findUnique: vi.fn().mockResolvedValue({ payoutsPausedAt: null }),
    },
  },
}));
vi.mock("../../lib/payments/payouts", () => ({
  getExpertEarningsSummary: vi.fn().mockResolvedValue({}),
  getExpertEarnings: vi
    .fn()
    .mockResolvedValue({ earnings: [], total: 0, hasMore: false }),
  checkPayoutEligibility: vi.fn().mockResolvedValue({}),
}));
vi.mock("../../lib/payments/payouts/payout-service", () => ({
  getExpertPayouts: vi.fn().mockResolvedValue([]),
  nextBatchTakesPaise: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../lib/payments/payouts/clawback-recovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/clawback-recovery")
  >("../../lib/payments/payouts/clawback-recovery")),
  clawbackRecoveredByPayout: vi.fn().mockResolvedValue(new Map()),
}));

const groupBy = prisma.expertEarnings.groupBy as Mock;
const findMany = prisma.expertPayout.findMany as Mock;

it("a COMPLETED payout with netAmountPaise null counts as amount − tdsAmountPaise in the tile", async () => {
  groupBy.mockResolvedValue([]);
  findMany.mockResolvedValue([
    {
      id: "po_1",
      amountPaise: BigInt(100_000),
      tdsAmountPaise: BigInt(100),
      netAmountPaise: BigInt(99_900),
    },
    {
      id: "po_2",
      amountPaise: BigInt(50_000),
      tdsAmountPaise: BigInt(50),
      netAmountPaise: null,
    },
  ]);

  const { totals } = await buildExpertEarningsPayload("cp_1");

  expect(findMany.mock.calls[0][0].where).toEqual({
    expertProfileId: "cp_1",
    status: "COMPLETED",
  });
  expect(totals.paidOut).toBe(99_900 + 49_950);
});

it("names INR on each earning row and its payment, though neither stores a currency", async () => {
  groupBy.mockResolvedValue([]);
  findMany.mockResolvedValue([]);
  vi.mocked(getExpertEarnings, { deep: true }).mockResolvedValueOnce({
    earnings: [
      {
        id: "e-1",
        expertProfileId: "cp_1",
        paymentId: "pay-1",
        expertSharePaise: 40_000,
        status: "READY",
        createdAt: new Date("2026-11-01T00:00:00Z"),
        payment: {
          id: "pay-1",
          amountPaise: 50_000,
          originalAmountPaise: 50_000,
          createdAt: new Date("2026-11-01T00:00:00Z"),
          paymentMethod: "CARD",
          organizationId: null,
          organization: null,
          legs: [],
          attributionSource: null,
          platformFeeBps: 1000,
          appointment: null,
        },
      },
    ],
    total: 1,
    hasMore: false,
  } as unknown as Awaited<ReturnType<typeof getExpertEarnings>>);
  const { earnings } = await buildExpertEarningsPayload("cp_1");
  const [row] = JSON.parse(JSON.stringify(earnings)) as {
    currency: string;
    payment: { currency: string };
  }[];
  expect([row.currency, row.payment.currency]).toEqual(["INR", "INR"]);
});

it("shows a FAILED payout with no recovery, even one read while a late completion retook it", async () => {
  groupBy.mockResolvedValue([]);
  findMany.mockResolvedValue([]);
  vi.mocked(getExpertPayouts, { deep: true }).mockResolvedValueOnce([
    {
      id: "po_failed",
      status: "FAILED",
      amountPaise: 50_000,
      tdsAmountPaise: 500,
      netAmountPaise: 49_500,
      tdsRateAppliedBps: 100,
      tdsFinancialYear: "2026-27",
      failureReason: "bank rejected",
    },
  ] as unknown as Awaited<ReturnType<typeof getExpertPayouts>>);
  vi.mocked(clawbackRecoveredByPayout, { deep: true })
    .mockResolvedValueOnce(new Map())
    .mockResolvedValueOnce(new Map([["po_failed", 2_000]]));

  const { payouts } = await buildExpertEarningsPayload("cp_1");

  expect(payouts[0]).toMatchObject({
    status: "FAILED",
    recoveredPaise: 0,
    tdsAmountPaise: 0,
    netAmountPaise: null,
  });
});

it("counts every earning by bucket from the grouped read, past the rows returned", async () => {
  const group = (status: string, _count: number) => ({
    status,
    _count,
    _sum: { expertSharePaise: BigInt(0), refundedSharePaise: BigInt(0) },
  });
  groupBy.mockResolvedValue([
    group("READY", 210),
    group("BATCHED", 5),
    group("PENDING", 40),
    group("HELD", 2),
    group("PENDING_TRUST", 1),
    group("PAID", 300),
    group("REFUNDED", 7),
  ]);
  findMany.mockResolvedValue([]);

  const { rowCounts } = await buildExpertEarningsPayload("cp_1");

  expect(rowCounts).toEqual({
    AVAILABLE: 215,
    PENDING: 43,
    PAID_OUT: 300,
    REFUNDED: 7,
  });
  expect(groupBy).toHaveBeenCalledTimes(1);
});

it("answers the attribution figures Postgres summed as safe numbers, with no rate before a first learner", async () => {
  const answer = (over: Record<string, bigint>) =>
    vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
      {
        ownLinkPaise: BigInt(0),
        marketplacePaise: BigInt(0),
        ownLinkCount: BigInt(0),
        marketplaceCount: BigInt(0),
        repeatLearners: BigInt(0),
        totalLearners: BigInt(0),
        ...over,
      },
    ]);
  answer({
    ownLinkPaise: BigInt(75_000),
    marketplacePaise: BigInt(120_000_000),
    ownLinkCount: BigInt(1),
    marketplaceCount: BigInt(1_500),
    repeatLearners: BigInt(1),
    totalLearners: BigInt(3),
  });
  expect(await readAttributionAndRepeatStats("cp_1", null)).toEqual({
    attributionBreakdown: {
      ownLinkPaise: 75_000,
      marketplacePaise: 120_000_000,
      ownLinkCount: 1,
      marketplaceCount: 1_500,
    },
    repeatLearnerStats: {
      repeatLearners: 1,
      totalLearners: 3,
      repeatLearnerRate: 33,
    },
  });

  answer({});
  const none = await readAttributionAndRepeatStats("cp_1", null);
  expect(none.repeatLearnerStats.repeatLearnerRate).toBeNull();

  answer({ ownLinkPaise: BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1) });
  await expect(readAttributionAndRepeatStats("cp_1", null)).rejects.toThrow(
    "safe range",
  );
});
