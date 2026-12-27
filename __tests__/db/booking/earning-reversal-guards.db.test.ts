/**
 * The guards on `ExpertEarningsReversal`, on real Postgres, with rows written by hand
 * after a hand-made change to the earning, as the writer does after its compare-and-set.
 * A ₹1,000 earning (100,000 paise): ₹200 reversed while READY, paid in a payout, then
 * ₹100 reversed. The split is read the way the expert's schedule reads it.
 */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { EarningStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { payOut, seedEarning, split } from "./harness-earning-reversal";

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

it("₹200 refunded while unpaid, paid ₹800, ₹100 taken back: two rows, the payout stamped on the second", async () => {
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
  expect(rows).toMatchObject([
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

it("an earning reversed while BATCHED names its payout and still counts as refunded before payout", async () => {
  const { host, earningId, refund } = await seedEarning();
  const payout = await prisma.expertPayout.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      amountPaise: BigInt(100_000),
      status: "PROCESSING",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
    },
    select: { id: true },
  });
  await prisma.expertEarnings.update({
    where: { id: earningId },
    data: { status: "BATCHED", payoutId: payout.id },
  });
  const r1 = await refund(25_000);
  await reverse(earningId, {
    from: 0,
    to: 20_000,
    fromStatus: "BATCHED",
    refundId: r1.id,
  });

  expect(
    await prisma.expertEarningsReversal.findMany({
      where: { expertEarningsId: earningId },
      select: { fromStatus: true, payoutId: true },
    }),
  ).toMatchObject([{ fromStatus: "BATCHED", payoutId: payout.id }]);
  expect(await split(earningId)).toMatchObject({
    takenBack: 0,
    refundedUnpaid: 20_000,
    complete: true,
  });
});

it("a change with no row (what a build without the rows does) reads as incomplete, by the difference", async () => {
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

it("refuses a row that does not carry the earning's total", async () => {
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
});

/** The earning's change to `to` with one row of `amount` ending there, in one transaction. */
const changeWithRow = (
  earningId: string,
  to: number,
  amount: number,
  refundId: string,
) =>
  prisma.$transaction(async (tx) => {
    await tx.expertEarnings.update({
      where: { id: earningId },
      data: { refundedSharePaise: to },
    });
    await tx.expertEarningsReversal.create({
      data: {
        expertEarningsId: earningId,
        amountPaise: amount,
        refundedTotalPaise: to,
        fromStatus: "READY",
        cause: "REFUND",
        refundId,
      },
    });
  });

it("accepts a row that starts above the last row's end: the paise between are an unrecorded change", async () => {
  const { earningId, refund } = await seedEarning();
  await changeWithRow(earningId, 20_000, 20_000, (await refund(25_000)).id);
  // 20,000 → 30,000 written as 5,000 starting at 25,000: 5,000 changed with no row.
  await changeWithRow(earningId, 30_000, 5_000, (await refund(12_500)).id);

  expect(await split(earningId)).toEqual({
    takenBack: 0,
    refundedUnpaid: 25_000,
    recorded: 25_000,
    complete: false,
    unrecorded: 5_000,
  });
});

it("refuses a row that overlaps the last row: two rows never claim the same paise", async () => {
  const { earningId, refund } = await seedEarning();
  await changeWithRow(earningId, 20_000, 20_000, (await refund(25_000)).id);
  const r2 = await refund(12_500);
  // 20,000 → 30,000 written as 15,000 starting at 15,000, inside the first row.
  await expect(changeWithRow(earningId, 30_000, 15_000, r2.id)).rejects.toThrow(
    /starts at 15000, below the end of the last row at 20000/,
  );
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earningId },
      select: { refundedSharePaise: true },
    }),
  ).toMatchObject({ refundedSharePaise: 20_000 });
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
