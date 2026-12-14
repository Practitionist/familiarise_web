/**
 * The contract on real Postgres: at commit, each change to a ₹1,000 earning's reversed
 * share (100,000 paise) has its row from the old total to the new one, and the share
 * never falls. Earnings with a gap from before the contract: `earning-reversal-rows`.
 */
import { Prisma } from "@prisma/client";
import prisma, { type Tx } from "../../../lib/prisma";
import { applyCappedEarningReversal } from "../../../lib/payments/payouts/earning-reversal-cas";
import {
  changeWithNoRow,
  seedEarning,
  split,
} from "./harness-earning-reversal";

/** The writer as a caller runs it, the earning read in the caller's transaction. */
async function writer(
  tx: Tx,
  earningId: string,
  requestPaise: number,
  refundId: string,
) {
  const row = await tx.expertEarnings.findUniqueOrThrow({
    where: { id: earningId },
    select: {
      id: true,
      expertSharePaise: true,
      refundedSharePaise: true,
      status: true,
    },
  });
  return applyCappedEarningReversal(tx, row, requestPaise, {
    cause: "REFUND",
    refundId,
  });
}

const shareOf = async (earningId: string) =>
  (
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earningId },
      select: { refundedSharePaise: true },
    })
  ).refundedSharePaise;

const rowCount = (earningId: string) =>
  prisma.expertEarningsReversal.count({
    where: { expertEarningsId: earningId },
  });

it("refuses ₹200 changed by a plain UPDATE with no row, and the share stays at 0", async () => {
  const { earningId } = await seedEarning();
  await expect(
    prisma.expertEarnings.update({
      where: { id: earningId },
      data: { refundedSharePaise: 20_000 },
    }),
  ).rejects.toThrow(/moved from 0 to 20000 with no ExpertEarningsReversal row/);
  expect(await shareOf(earningId)).toBe(0);
});

it("commits ₹200 then ₹150 in one transaction, each with its row from the writer", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  const r2 = await refund(18_750);
  await prisma.$transaction(
    async (tx) => {
      await writer(tx, earningId, 20_000, r1.id);
      await writer(tx, earningId, 15_000, r2.id);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );

  expect(
    await prisma.expertEarningsReversal.findMany({
      where: { expertEarningsId: earningId },
      orderBy: { refundedTotalPaise: "asc" },
      select: { amountPaise: true, refundedTotalPaise: true },
    }),
  ).toMatchObject([
    { amountPaise: 20_000, refundedTotalPaise: 20_000 },
    { amountPaise: 15_000, refundedTotalPaise: 35_000 },
  ]);
  expect(await split(earningId)).toMatchObject({ complete: true });
});

it("refuses two changes in one transaction under one row: ₹200 then ₹150 each need their own", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(43_750);
  await expect(
    prisma.$transaction(async (tx) => {
      await tx.expertEarnings.update({
        where: { id: earningId },
        data: { refundedSharePaise: 20_000 },
      });
      await tx.expertEarnings.update({
        where: { id: earningId },
        data: { refundedSharePaise: 35_000 },
      });
      // One row from 0 to 35,000: neither change starts and ends where it does.
      await tx.expertEarningsReversal.create({
        data: {
          expertEarningsId: earningId,
          amountPaise: 35_000,
          refundedTotalPaise: 35_000,
          fromStatus: "READY",
          cause: "REFUND",
          refundId: r1.id,
        },
      });
    }),
  ).rejects.toThrow(/moved from 0 to 20000 with no ExpertEarningsReversal row/);
  expect(await shareOf(earningId)).toBe(0);
  expect(await rowCount(earningId)).toBe(0);
});

it("refuses a fall in the reversed share from ₹300 to ₹200", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(37_500);
  await prisma.$transaction((tx) => writer(tx, earningId, 30_000, r1.id));
  await expect(
    prisma.expertEarnings.update({
      where: { id: earningId },
      data: { refundedSharePaise: 20_000 },
    }),
  ).rejects.toThrow(/reversed share fell from 30000 to 20000/);
  expect(await shareOf(earningId)).toBe(30_000);
});

it("leaves an UPDATE that sets the reversed share to its own value alone", async () => {
  const { earningId } = await seedEarning();
  await expect(
    prisma.expertEarnings.update({
      where: { id: earningId },
      data: { status: "HELD", refundedSharePaise: 0 },
    }),
  ).resolves.toMatchObject({ status: "HELD" });
});

it("accepts a row with no change only inside a gap from before the contract, ending at the earning's total", async () => {
  const { earningId, refund } = await seedEarning();
  await changeWithNoRow(earningId, 20_000);
  const r1 = await refund(25_000);
  // Records the ₹200 the earning already holds; the share does not move.
  await prisma.expertEarningsReversal.create({
    data: {
      expertEarningsId: earningId,
      amountPaise: 20_000,
      refundedTotalPaise: 20_000,
      fromStatus: "READY",
      cause: "REFUND",
      refundId: r1.id,
    },
  });

  expect(await shareOf(earningId)).toBe(20_000);
  expect(await split(earningId)).toMatchObject({
    recorded: 20_000,
    complete: true,
  });
});
