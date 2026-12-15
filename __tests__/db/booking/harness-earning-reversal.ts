/** A ₹1,000 expert earning (100,000 paise) on a ₹1,250 card payment, its refunds, reversals and payout, and the split of its rows. */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { applyCappedEarningReversal } from "../../../lib/payments/payouts/earning-reversal-cas";
import { seedConsultee, seedHost } from "./harness";

export const SHARE = 100_000;

/** The earning, for a new expert or for `forHost`'s. */
export async function seedEarning(
  forHost?: Awaited<ReturnType<typeof seedHost>>,
) {
  const host = forHost ?? (await seedHost());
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
  const dispute = (amountPaise: number) =>
    prisma.dispute.create({
      data: {
        paymentId: payment.id,
        amountPaise: BigInt(amountPaise),
        reason: "chargeback",
        status: "LOST",
        disputeId: `disp_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
  return {
    host,
    paymentId: payment.id,
    earningId: earning.id,
    refund,
    dispute,
  };
}

/** The writer as a caller runs it: one Serializable transaction, the earning read in it. */
export function reverse(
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

export async function payOut(hostProfileId: string, earningId: string) {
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

/** A change to the reversed share with no row, as made before the contract; the replica role skips its trigger. */
export const changeWithNoRow = (earningId: string, to: number) =>
  prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
    await tx.expertEarnings.update({
      where: { id: earningId },
      data: { refundedSharePaise: to },
    });
  });

/** The schedule's read of one earning's rows: taken back, refunded unpaid, and whether they cover the total. */
export async function split(earningId: string) {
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
