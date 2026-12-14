/**
 * The earning reversal writer on real Postgres: each change it makes to a ₹1,000
 * earning's reversed share writes its row in the same transaction, and the expert's
 * schedule reads the split from the rows. An earning changed before the rows were
 * kept (a plain UPDATE, as the build before this one does) reads as incomplete.
 */
import { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { applyCappedEarningReversal } from "../../../lib/payments/payouts/earning-reversal-cas";
import { payOut, seedEarning, split } from "./harness-earning-reversal";

/** The writer as a caller runs it: one Serializable transaction, the earning read in it. */
function reverse(
  earningId: string,
  requestPaise: number,
  source: Parameters<typeof applyCappedEarningReversal>[3],
) {
  return prisma.$transaction(
    async (tx) => {
      const row = await tx.expertEarnings.findUniqueOrThrow({
        where: { id: earningId },
        select: {
          id: true,
          expertSharePaise: true,
          refundedSharePaise: true,
          status: true,
        },
      });
      return applyCappedEarningReversal(tx, row, requestPaise, source);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

const rowsOf = (earningId: string) =>
  prisma.expertEarningsReversal.findMany({
    where: { expertEarningsId: earningId },
    orderBy: { refundedTotalPaise: "asc" },
    select: {
      amountPaise: true,
      refundedTotalPaise: true,
      fromStatus: true,
      payoutId: true,
      cause: true,
      refundId: true,
      disputeId: true,
    },
  });

it("₹200 refunded while unpaid, paid ₹800, ₹100 taken back: rows 200 then 100, totals 200 then 300", async () => {
  const { host, earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  await reverse(earningId, 20_000, { cause: "REFUND", refundId: r1.id });
  const payoutId = await payOut(host.expertProfileId, earningId);
  const r2 = await refund(12_500);
  await reverse(earningId, 10_000, { cause: "REFUND", refundId: r2.id });

  expect(await rowsOf(earningId)).toMatchObject([
    {
      amountPaise: 20_000,
      refundedTotalPaise: 20_000,
      fromStatus: "READY",
      payoutId: null,
      cause: "REFUND",
      refundId: r1.id,
      disputeId: null,
    },
    {
      amountPaise: 10_000,
      refundedTotalPaise: 30_000,
      fromStatus: "PAID",
      payoutId,
      cause: "REFUND",
      refundId: r2.id,
      disputeId: null,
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

it("a lost chargeback on a paid earning names its dispute", async () => {
  const { host, earningId, dispute } = await seedEarning();
  await payOut(host.expertProfileId, earningId);
  const d = await dispute(62_500);
  await reverse(earningId, 50_000, { cause: "CHARGEBACK", disputeId: d.id });

  expect(await rowsOf(earningId)).toMatchObject([
    {
      amountPaise: 50_000,
      refundedTotalPaise: 50_000,
      fromStatus: "PAID",
      cause: "CHARGEBACK",
      refundId: null,
      disputeId: d.id,
    },
  ]);
});

it("₹200 changed by a plain UPDATE (no row), then ₹100 by the writer: the schedule sees ₹200 unrecorded", async () => {
  const { earningId, refund } = await seedEarning();
  await prisma.expertEarnings.update({
    where: { id: earningId },
    data: { refundedSharePaise: 20_000 },
  });
  const r2 = await refund(12_500);
  await reverse(earningId, 10_000, { cause: "REFUND", refundId: r2.id });

  expect(await rowsOf(earningId)).toMatchObject([
    { amountPaise: 10_000, refundedTotalPaise: 30_000 },
  ]);
  expect(await split(earningId)).toEqual({
    takenBack: 0,
    refundedUnpaid: 10_000,
    recorded: 10_000,
    complete: false,
    unrecorded: 20_000,
  });
});

it("a reversal by the previous build between two of this build's writes leaves a gap, and the next reversal is still written", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  await reverse(earningId, 20_000, { cause: "REFUND", refundId: r1.id });
  // The previous build: 10,000 more with no row.
  await prisma.expertEarnings.update({
    where: { id: earningId },
    data: { refundedSharePaise: 30_000 },
  });
  const r3 = await refund(12_500);
  await reverse(earningId, 10_000, { cause: "REFUND", refundId: r3.id });

  expect(await rowsOf(earningId)).toMatchObject([
    { amountPaise: 20_000, refundedTotalPaise: 20_000, refundId: r1.id },
    { amountPaise: 10_000, refundedTotalPaise: 40_000, refundId: r3.id },
  ]);
  expect(await split(earningId)).toMatchObject({
    recorded: 30_000,
    complete: false,
    unrecorded: 10_000,
  });
});

it("the same refund reversing the earning twice fails the second transaction, which leaves nothing behind", async () => {
  const { earningId, refund } = await seedEarning();
  const r1 = await refund(25_000);
  await reverse(earningId, 20_000, { cause: "REFUND", refundId: r1.id });

  await expect(
    reverse(earningId, 10_000, { cause: "REFUND", refundId: r1.id }),
  ).rejects.toThrow(/Unique constraint failed/);
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earningId },
      select: { refundedSharePaise: true },
    }),
  ).toMatchObject({ refundedSharePaise: 20_000 });
  expect(await rowsOf(earningId)).toHaveLength(1);
});
