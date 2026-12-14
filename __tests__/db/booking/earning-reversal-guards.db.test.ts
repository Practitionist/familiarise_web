/**
 * The guards on `ExpertEarningsReversal`, on real Postgres, with rows written by hand
 * after a hand-made change to the earning, as the writer does after its compare-and-set.
 * A ₹1,000 earning (100,000 paise): ₹200 reversed while READY, paid in a payout, then
 * ₹100 reversed. The split is read the way the expert's schedule reads it.
 */
import { randomUUID } from "node:crypto";
import type { EarningStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { seedConsultee, seedHost } from "./harness";

const SHARE = 100_000;

async function seedEarning() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(125_000),
      originalAmountPaise: BigInt(125_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(125_000) }] },
      expiresAt: null,
    },
  });
  const earning = await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(125_000),
      platformFeePaise: BigInt(25_000),
      expertSharePaise: BigInt(SHARE),
      status: "READY",
    },
  });
  const refund = (amountPaise: number) =>
    prisma.refund.create({
      data: {
        paymentId: payment.id,
        amountPaise: BigInt(amountPaise),
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
  return { host, paymentId: payment.id, earningId: earning.id, refund };
}

/** The earning's change and its row, in one transaction, the order the writer uses. */
function reverse(
  earningId: string,
  row: {
    from: number;
    to: number;
    fromStatus: EarningStatus;
    refundId: string;
    payoutId?: string | null;
  },
) {
  return prisma.$transaction(async (tx) => {
    await tx.expertEarnings.update({
      where: { id: earningId },
      data: { refundedSharePaise: row.to },
    });
    return tx.expertEarningsReversal.create({
      data: {
        expertEarningsId: earningId,
        amountPaise: row.to - row.from,
        refundedTotalPaise: row.to,
        fromStatus: row.fromStatus,
        cause: "REFUND",
        refundId: row.refundId,
        payoutId: row.payoutId ?? null,
      },
    });
  });
}

async function payOut(hostProfileId: string, earningId: string) {
  const payout = await prisma.expertPayout.create({
    data: {
      expertProfileId: hostProfileId,
      provider: "RAZORPAY",
      amountPaise: BigInt(80_000),
      status: "COMPLETED",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
    },
  });
  await prisma.expertEarnings.update({
    where: { id: earningId },
    data: { status: "PAID", payoutId: payout.id, paidAt: new Date() },
  });
  return payout.id;
}

/** The schedule's read of one earning's rows: taken back, refunded unpaid, and whether they cover the total. */
async function split(earningId: string) {
  const [row] = await prisma.$queryRaw<
    {
      takenBack: bigint;
      refundedUnpaid: bigint;
      recorded: bigint;
      complete: boolean;
      unrecorded: bigint;
    }[]
  >`
    SELECT rv."takenBack", rv."refundedUnpaid", rv."recorded",
           rv."recorded" = e."refundedSharePaise" AS "complete",
           e."refundedSharePaise" - rv."recorded" AS "unrecorded"
      FROM "ExpertEarnings" e
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(r."amountPaise") FILTER (WHERE r."fromStatus" = 'PAID'), 0)::bigint AS "takenBack",
          COALESCE(SUM(r."amountPaise") FILTER (WHERE r."fromStatus" <> 'PAID'), 0)::bigint AS "refundedUnpaid",
          COALESCE(SUM(r."amountPaise"), 0)::bigint AS "recorded"
        FROM "ExpertEarningsReversal" r
        WHERE r."expertEarningsId" = e."id"
      ) rv ON TRUE
     WHERE e."id" = ${earningId}::uuid`;
  return {
    takenBack: Number(row.takenBack),
    refundedUnpaid: Number(row.refundedUnpaid),
    recorded: Number(row.recorded),
    complete: row.complete,
    unrecorded: Number(row.unrecorded),
  };
}

it("₹200 refunded while unpaid, paid ₹800, ₹100 taken back: two chained rows, the payout stamped on the second", async () => {
  const { host, earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  await reverse(earningId, {
    from: 0,
    to: 20_000,
    fromStatus: "READY",
    refundId: r1.id,
  });
  const payoutId = await payOut(host.expertProfileId, earningId);
  const r2 = await refund(12_500);
  // The trigger takes the payout from the earning, whatever the insert said.
  await reverse(earningId, {
    from: 20_000,
    to: 30_000,
    fromStatus: "PAID",
    refundId: r2.id,
    payoutId: null,
  });

  const rows = await prisma.expertEarningsReversal.findMany({
    where: { expertEarningsId: earningId },
    orderBy: { refundedTotalPaise: "asc" },
    select: {
      amountPaise: true,
      refundedTotalPaise: true,
      fromStatus: true,
      payoutId: true,
    },
  });
  expect(rows).toEqual([
    {
      amountPaise: 20_000,
      refundedTotalPaise: 20_000,
      fromStatus: "READY",
      payoutId: null,
    },
    {
      amountPaise: 10_000,
      refundedTotalPaise: 30_000,
      fromStatus: "PAID",
      payoutId,
    },
  ]);
  expect(await split(earningId)).toEqual({
    takenBack: 10_000,
    refundedUnpaid: 20_000,
    recorded: 30_000,
    complete: true,
    unrecorded: 0,
  });
});

it("a change with no row (what a build without the rows does) reads as some reversals predating the rows", async () => {
  const { earningId, refund } = await seedEarning();
  await prisma.expertEarnings.update({
    where: { id: earningId },
    data: { refundedSharePaise: 20_000 },
  });
  const r2 = await refund(12_500);
  await reverse(earningId, {
    from: 20_000,
    to: 30_000,
    fromStatus: "READY",
    refundId: r2.id,
  });

  expect(await split(earningId)).toEqual({
    takenBack: 0,
    refundedUnpaid: 10_000,
    recorded: 10_000,
    complete: false,
    unrecorded: 20_000,
  });
});

it("refuses a row update and a row delete", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  const { id } = await reverse(earningId, {
    from: 0,
    to: 20_000,
    fromStatus: "READY",
    refundId: r1.id,
  });

  await expect(
    prisma.expertEarningsReversal.update({
      where: { id },
      data: { amountPaise: 1 },
    }),
  ).rejects.toThrow(/append-only \(UPDATE refused\)/);
  await expect(
    prisma.expertEarningsReversal.delete({ where: { id } }),
  ).rejects.toThrow(/append-only \(DELETE refused\)/);
  expect(
    await prisma.expertEarningsReversal.count({
      where: { expertEarningsId: earningId },
    }),
  ).toBe(1);
});

it("refuses a row that does not carry the earning's total, or does not start where the last row ended", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  // Written before the earning's change: the earning still holds 0.
  await expect(
    prisma.expertEarningsReversal.create({
      data: {
        expertEarningsId: earningId,
        amountPaise: 20_000,
        refundedTotalPaise: 20_000,
        fromStatus: "READY",
        cause: "REFUND",
        refundId: r1.id,
      },
    }),
  ).rejects.toThrow(/says total 20000, the earning holds 0/);

  await reverse(earningId, {
    from: 0,
    to: 20_000,
    fromStatus: "READY",
    refundId: r1.id,
  });
  const r2 = await refund(12_500);
  // 20,000 → 30,000 written as 5,000 starting at 25,000.
  await expect(
    prisma.$transaction(async (tx) => {
      await tx.expertEarnings.update({
        where: { id: earningId },
        data: { refundedSharePaise: 30_000 },
      });
      await tx.expertEarningsReversal.create({
        data: {
          expertEarningsId: earningId,
          amountPaise: 5_000,
          refundedTotalPaise: 30_000,
          fromStatus: "READY",
          cause: "REFUND",
          refundId: r2.id,
        },
      });
    }),
  ).rejects.toThrow(/starts at 25000, the last row ended at 20000/);
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earningId },
      select: { refundedSharePaise: true },
    }),
  ).toEqual({ refundedSharePaise: 20_000 });
});

it("records one reversal of an earning per refund", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  await reverse(earningId, {
    from: 0,
    to: 20_000,
    fromStatus: "READY",
    refundId: r1.id,
  });
  await expect(
    reverse(earningId, {
      from: 20_000,
      to: 30_000,
      fromStatus: "READY",
      refundId: r1.id,
    }),
  ).rejects.toThrow(/Unique constraint failed/);
  expect(
    await prisma.expertEarningsReversal.count({
      where: { expertEarningsId: earningId },
    }),
  ).toBe(1);
});

it("refuses a row whose cause names the wrong source", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  await expect(
    prisma.$transaction(async (tx) => {
      await tx.expertEarnings.update({
        where: { id: earningId },
        data: { refundedSharePaise: 20_000 },
      });
      await tx.expertEarningsReversal.create({
        data: {
          expertEarningsId: earningId,
          amountPaise: 20_000,
          refundedTotalPaise: 20_000,
          fromStatus: "READY",
          cause: "CHARGEBACK",
          refundId: r1.id,
        },
      });
    }),
  ).rejects.toThrow(/expert_earnings_reversal_source/);
});

it("refuses an earning inserted with a reversed share", async () => {
  const { host, paymentId } = await seedEarning();
  await expect(
    prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId,
        role: "COLLABORATOR",
        grossAmountPaise: BigInt(10_000),
        platformFeePaise: BigInt(2_000),
        expertSharePaise: BigInt(8_000),
        refundedSharePaise: BigInt(100),
        status: "READY",
      },
    }),
  ).rejects.toThrow(/inserted with reversed share 100/);
});
