/**
 * The expert's earnings figures on real Postgres: every sum is what is left after refunds, and a session that cost
 * nothing is no line in the list, its count or its export.
 */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import { buildExpertEarningsPayload } from "../../lib/data/expert-earnings-analytics";
import { readPersonalEarningsPage } from "../../lib/data/expert-earnings-history";
import { readEarningsSchedule } from "../../lib/data/expert-earnings-schedule";
import prisma from "../../lib/prisma";
import { seedLearner } from "./booking/harness";
import { seedPayee, seedReadyEarning } from "./booking/harness-payout-failures";

/** A free session as checkout settles it: nothing paid, nothing earned, one earning row. */
async function seedFreeEarning(expertProfileId: string) {
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(0),
      originalAmountPaise: BigInt(0),
      paymentMethod: "NONE",
      paymentIntent: `free_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: (await seedLearner()).userId,
      expiresAt: null,
    },
  });
  await prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(0),
      platformFeePaise: BigInt(0),
      expertSharePaise: BigInt(0),
      status: "PENDING",
    },
  });
}

it("sums what refunds left, and leaves a free session out of the list", async () => {
  const { host, buyer } = await seedPayee();
  const cp = host.expertProfileId;
  const earning = await seedReadyEarning(cp, buyer.userId, 80_000);
  await prisma.expertEarnings.update({
    where: { id: earning.id },
    data: { refundedSharePaise: BigInt(30_000) },
  });
  await seedFreeEarning(cp);

  const page = await buildExpertEarningsPayload(cp);
  expect(page.summary).toMatchObject({
    readyEarnings: 50_000,
    totalEarnings: 50_000,
    pendingEarnings: 0,
  });
  expect(page.earnings.map((e) => e.id)).toEqual([earning.id]);
  expect(page.pagination.total).toBe(1);

  const schedule = await readEarningsSchedule(cp, new Date());
  expect(schedule.map((r) => r.sharePaise)).toEqual([80_000]);

  const history = await readPersonalEarningsPage(cp, {}, null, 50);
  expect(history.rows.map((r) => r.id)).toEqual([earning.id]);
});
