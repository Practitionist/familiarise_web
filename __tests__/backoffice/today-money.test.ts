/**
 * @jest-environment node
 */

/** Home's "Today" figures: four statements in one transaction, each from the start of the IST day. */

import {
  readTodayMoney,
  todayMoneyWhere,
} from "../../lib/backoffice/today-money";
import { todayMoneySchema } from "../../lib/backoffice/today-money-schema";

const mockPrisma = {
  payment: { aggregate: jest.fn((args: unknown) => ({ payment: args })) },
  refund: { aggregate: jest.fn((args: unknown) => ({ refund: args })) },
  dispute: { count: jest.fn((args: unknown) => ({ dispute: args })) },
  expertPayout: { aggregate: jest.fn((args: unknown) => ({ payout: args })) },
  $transaction: jest.fn(),
};

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));

// 9 Dec 2026, 02:00 IST: the IST day began at 18:30 UTC on the 8th.
const NOW = new Date("2026-12-08T20:30:00.000Z");
const IST_DAY_START = new Date("2026-12-08T18:30:00.000Z");

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.$transaction.mockResolvedValue([
    { _count: { _all: 9 }, _sum: { amountPaise: BigInt(1_230_000) } },
    { _count: { _all: 1 }, _sum: { amountPaise: 100_000 } },
    2,
    { _count: { _all: 0 }, _sum: { amount: null } },
  ]);
});

it("counts each figure from the start of the IST day, not the UTC day", () => {
  expect(todayMoneyWhere(IST_DAY_START)).toEqual({
    captured: {
      paymentStatus: "SUCCEEDED",
      OR: [
        { capturedAt: { gte: IST_DAY_START } },
        { capturedAt: null, createdAt: { gte: IST_DAY_START } },
      ],
    },
    refunded: { status: "SUCCEEDED", createdAt: { gte: IST_DAY_START } },
    disputesOpened: { createdAt: { gte: IST_DAY_START } },
    payoutsSent: { status: "COMPLETED", processedAt: { gte: IST_DAY_START } },
  });
});

it("reads the four figures in one transaction, a count and its amount per statement", async () => {
  const today = await readTodayMoney(NOW);
  const where = todayMoneyWhere(IST_DAY_START);

  expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
  expect(mockPrisma.$transaction.mock.calls[0][0]).toHaveLength(4);
  expect(mockPrisma.payment.aggregate).toHaveBeenCalledWith({
    where: where.captured,
    _count: { _all: true },
    _sum: { amountPaise: true },
  });
  expect(mockPrisma.refund.aggregate).toHaveBeenCalledWith({
    where: where.refunded,
    _count: { _all: true },
    _sum: { amountPaise: true },
  });
  expect(mockPrisma.dispute.count).toHaveBeenCalledWith({
    where: where.disputesOpened,
  });
  expect(mockPrisma.expertPayout.aggregate).toHaveBeenCalledWith({
    where: where.payoutsSent,
    _count: { _all: true },
    _sum: { amount: true },
  });
  expect(today).toEqual({
    since: IST_DAY_START.toISOString(),
    captured: { count: 9, amountPaise: 1_230_000 },
    refunded: { count: 1, amountPaise: 100_000 },
    disputesOpened: 2,
    payoutsSent: { count: 0, amountPaise: 0 },
  });
  expect(todayMoneySchema.safeParse(today).success).toBe(true);
});
