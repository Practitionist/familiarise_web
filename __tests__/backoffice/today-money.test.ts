/**
 * @vitest-environment node
 */

/** Home's "Today" figures: four statements in one transaction, each over the IST day. */

import { beforeEach, expect, it, vi } from "vitest";
import {
  readTodayMoney,
  todayMoneyWhere,
} from "../../lib/backoffice/today-money";
import { todayMoneySchema } from "../../lib/backoffice/today-money-schema";

const mockPrisma = vi.hoisted(() => ({
  payment: {
    aggregate: vi.fn(function (args: unknown) {
      return { payment: args };
    }),
  },
  refund: {
    aggregate: vi.fn(function (args: unknown) {
      return { refund: args };
    }),
  },
  dispute: {
    count: vi.fn(function (args: unknown) {
      return { dispute: args };
    }),
  },
  expertPayout: {
    aggregate: vi.fn(function (args: unknown) {
      return { payout: args };
    }),
  },
  $transaction: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));

// 9 Dec 2026, 02:00 IST: the IST day began at 18:30 UTC on the 8th.
const NOW = new Date("2026-12-08T20:30:00.000Z");
const IST_DAY_START = new Date("2026-12-08T18:30:00.000Z");
const IST_DAY = {
  gte: IST_DAY_START,
  lt: new Date("2026-12-09T18:30:00.000Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.$transaction.mockResolvedValue([
    { _count: { _all: 9 }, _sum: { amountPaise: BigInt(1_230_000) } },
    { _count: { _all: 1 }, _sum: { amountPaise: 100_000 } },
    2,
    { _count: { _all: 0 }, _sum: { amountPaise: null } },
  ]);
});

it("counts each figure over the IST day, not the UTC day", () => {
  expect(todayMoneyWhere(IST_DAY)).toEqual({
    captured: {
      paymentStatus: "SUCCEEDED",
      OR: [{ capturedAt: IST_DAY }, { capturedAt: null, createdAt: IST_DAY }],
    },
    refunded: { status: "SUCCEEDED", createdAt: IST_DAY },
    disputesOpened: { createdAt: IST_DAY },
    payoutsSent: { status: "COMPLETED", processedAt: IST_DAY },
  });
});

it("reads the four figures in one transaction, a count and its amount per statement", async () => {
  const today = await readTodayMoney(NOW);
  const where = todayMoneyWhere(IST_DAY);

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
    _sum: { amountPaise: true },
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
