import type { Prisma } from "@prisma/client";

import { sumPaise } from "@/lib/payments/utils/money";
import prisma from "@/lib/prisma";

import { istDayOf, type InstantRange } from "./list-date-range";
import {
  disputeDayWhere,
  paidPayoutDayWhere,
  paymentDayWhere,
  refundDayWhere,
} from "./money-list-filters";
import type { TodayMoney } from "./today-money-schema";

/**
 * What each of Home's "Today" figures counts on one India day. Each is the
 * `where` its list filters by for that status and day, so a figure's link
 * opens the rows it counted.
 */
export function todayMoneyWhere(day: InstantRange) {
  return {
    captured: { paymentStatus: "SUCCEEDED", ...paymentDayWhere(day) },
    refunded: { status: "SUCCEEDED", ...refundDayWhere(day) },
    disputesOpened: disputeDayWhere(day),
    payoutsSent: paidPayoutDayWhere(day),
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
  const day = istDayOf(now);
  const where = todayMoneyWhere(day);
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
        _sum: { amountPaise: true },
      }),
    ]);
  return {
    since: day.gte.toISOString(),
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
      amountPaise: sumPaise(payoutsSent._sum.amountPaise),
    },
  };
}
