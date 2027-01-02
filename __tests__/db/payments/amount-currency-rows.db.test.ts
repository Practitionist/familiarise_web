/** Rows the money extension reads are proxies; an answer built from them names the currency at every level. */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import prisma from "../../../lib/prisma";
import { withAmountCurrency } from "../../../lib/payments/settlement-currency";
import { seedUser } from "../seed";

it.each(["join", "query"] as const)(
  "names the currency on a payment read whole and on its nested legs (%s)",
  async (relationLoadStrategy) => {
    const { userId } = await seedUser();
    const { id } = await prisma.payment.create({
      data: {
        amountPaise: BigInt(50_000),
        originalAmountPaise: BigInt(50_000),
        paymentMethod: "CARD",
        paymentIntent: `order_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId,
        isMockPayment: true,
        legs: { create: [{ source: "CARD", amountPaise: BigInt(50_000) }] },
      },
      select: { id: true },
    });
    const data = await prisma.payment.findUniqueOrThrow({
      relationLoadStrategy,
      where: { id },
      include: { legs: true, user: { select: { id: true } } },
    });

    const body = JSON.parse(JSON.stringify(withAmountCurrency({ data })));

    expect(body).toMatchObject({
      data: {
        amountPaise: 50_000,
        createdAt: data.createdAt.toISOString(),
        currency: "INR",
        legs: [{ amountPaise: 50_000, currency: "INR" }],
      },
    });
    expect(body.data.user).toEqual({ id: userId });
  },
);
