import type { Prisma } from "@prisma/client";

import { istDayStart } from "@/lib/compliance/ist-period";
import { sumPaise } from "@/lib/payments/utils/money";
import prisma from "@/lib/prisma";

import type { TodayMoney } from "./today-money-schema";

/**
 * What each of Home's "Today" figures counts, from the start of the IST day.
 * A refund carries no completion time, so a refund counts on the day it was
 * created once it has succeeded.
 */
export function todayMoneyWhere(since: Date) {
  return {
    captured: {
      paymentStatus: "SUCCEEDED",
      // Rails confirmed at checkout carry no capture time; they count from creation.
      OR: [
        { capturedAt: { gte: since } },
        { capturedAt: null, createdAt: { gte: since } },
      ],
    },
    refunded: { status: "SUCCEEDED", createdAt: { gte: since } },
    disputesOpened: { createdAt: { gte: since } },
    payoutsSent: { status: "COMPLETED", processedAt: { gte: since } },
  } satisfies {
    captured: Prisma.PaymentWhereInput;
    refunded: Prisma.RefundWhereInput;
    disputesOpened: Prisma.DisputeWhereInput;
    payoutsSent: Prisma.ExpertPayoutWhereInput;
  };
}

const COUNT_ALL = { _all: true } as const;

/** Today's money in four statements, one per figure, so a count and its amount share a snapshot. */
export async function readTodayMoney(
  now: Date = new Date(),
): Promise<TodayMoney> {
  const since = istDayStart(now);
  const where = todayMoneyWhere(since);
  const [captured, refunded, disputesOpened, payoutsSent] =
    await prisma.$transaction([
      prisma.payment.aggregate({
        where: where.captured,
        _count: COUNT_ALL,
        _sum: { amountPaise: true },
      }),
      prisma.refund.aggregate({
        where: where.refunded,
        _count: COUNT_ALL,
        _sum: { amountPaise: true },
      }),
      prisma.dispute.count({ where: where.disputesOpened }),
      prisma.expertPayout.aggregate({
        where: where.payoutsSent,
        _count: COUNT_ALL,
        _sum: { amount: true },
      }),
    ]);
  return {
    since: since.toISOString(),
    captured: {
      count: captured._count._all,
      amountPaise: sumPaise(captured._sum.amountPaise),
    },
    refunded: {
      count: refunded._count._all,
      amountPaise: sumPaise(refunded._sum.amountPaise),
    },
    disputesOpened,
    payoutsSent: {
      count: payoutsSent._count._all,
      amountPaise: sumPaise(payoutsSent._sum.amount),
    },
  };
}
