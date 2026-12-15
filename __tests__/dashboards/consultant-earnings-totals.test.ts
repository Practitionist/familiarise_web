/**
 * @jest-environment node
 */

/**
 * #1675 PR-Y review round — the Paid-out tile is Σ over COMPLETED payouts of
 * `netAmountPaise ?? amount − tdsAmountPaise`, never `_sum(netAmountPaise)`: the failure
 * and reversal paths null `netAmountPaise`, and a payout completed after a failed
 * attempt would otherwise vanish from the tile while its row shows the net.
 */

import prisma from "@/lib/prisma";
import { buildConsultantEarningsPayload } from "@/lib/data/consultant-earnings-analytics";
import { getConsultantEarnings } from "@/lib/payments/payouts";
import { getConsultantPayouts } from "@/lib/payments/payouts/payout-service";
import { clawbackRecoveredByPayout } from "@/lib/payments/payouts/clawback-recovery";

jest.mock("server-only", () => ({}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertEarnings: { groupBy: jest.fn() },
    expertPayout: { findMany: jest.fn() },
    ledgerTransaction: { findMany: jest.fn().mockResolvedValue([]) },
    ledgerEntry: { findMany: jest.fn().mockResolvedValue([]) },
    platformPayoutConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    expertProfile: {
      findUnique: jest.fn().mockResolvedValue({ payoutsPausedAt: null }),
    },
  },
}));
jest.mock("../../lib/payments/payouts", () => ({
  getConsultantEarningsSummary: jest.fn().mockResolvedValue({}),
  getConsultantEarnings: jest
    .fn()
    .mockResolvedValue({ earnings: [], total: 0, hasMore: false }),
  checkPayoutEligibility: jest.fn().mockResolvedValue({}),
}));
jest.mock("../../lib/payments/payouts/payout-service", () => ({
  getConsultantPayouts: jest.fn().mockResolvedValue([]),
  nextBatchTakesPaise: jest.fn().mockResolvedValue(null),
}));
jest.mock("../../lib/payments/payouts/clawback-recovery", () => ({
  ...jest.requireActual("../../lib/payments/payouts/clawback-recovery"),
  clawbackRecoveredByPayout: jest.fn().mockResolvedValue(new Map()),
}));

const groupBy = prisma.expertEarnings.groupBy as jest.Mock;
const findMany = prisma.expertPayout.findMany as jest.Mock;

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

  const { totals } = await buildConsultantEarningsPayload("cp_1");

  expect(findMany.mock.calls[0][0].where).toEqual({
    expertProfileId: "cp_1",
    status: "COMPLETED",
  });
  expect(totals.paidOut).toBe(99_900 + 49_950);
});

it("names INR on each earning row and its payment, though neither stores a currency", async () => {
  groupBy.mockResolvedValue([]);
  findMany.mockResolvedValue([]);
  jest.mocked(getConsultantEarnings).mockResolvedValueOnce({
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
  } as unknown as Awaited<ReturnType<typeof getConsultantEarnings>>);
  const { earnings } = await buildConsultantEarningsPayload("cp_1");
  const [row] = JSON.parse(JSON.stringify(earnings)) as {
    currency: string;
    payment: { currency: string };
  }[];
  expect([row.currency, row.payment.currency]).toEqual(["INR", "INR"]);
});

it("shows a FAILED payout with no recovery, even one read while a late completion retook it", async () => {
  groupBy.mockResolvedValue([]);
  findMany.mockResolvedValue([]);
  jest.mocked(getConsultantPayouts).mockResolvedValueOnce([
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
  ] as unknown as Awaited<ReturnType<typeof getConsultantPayouts>>);
  jest
    .mocked(clawbackRecoveredByPayout)
    .mockResolvedValueOnce(new Map())
    .mockResolvedValueOnce(new Map([["po_failed", 2_000]]));

  const { payouts } = await buildConsultantEarningsPayload("cp_1");

  expect(payouts[0]).toMatchObject({
    status: "FAILED",
    recoveredPaise: 0,
    tdsAmountPaise: 0,
    netAmountPaise: null,
  });
});
