/**
 * Referral credit earned through a practice purchase, on real Postgres: from the go-live moment it can't be spent, and
 * the vest job takes the unspent rest back once, with the books in balance and one message to the person.
 */
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";

import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import {
  hasVestReferralWork,
  runVestReferralCredits,
} from "../../../lib/referrals/vesting";
import {
  applyCreditsToPayment,
  getUserCredits,
  reverseCreditsForPayment,
} from "../../../lib/referrals/service";
import prisma from "../../../lib/prisma";
import { wholeSecond } from "../../fixtures/whole-second";
import { seedUser } from "../seed";

const REWARD = 50_000;
/** In the past for every row written now, so "before" is set by hand. */
const MOMENT = wholeSecond(Date.now() - 60_000);
const BEFORE = new Date(MOMENT.getTime() - 3_600_000);

const goLive = () => vi.stubEnv("PAYMENTS_LIVE_FROM", MOMENT.toISOString());
afterEach(() => vi.unstubAllEnvs());

const payment = (userId: string, at?: Date) =>
  prisma.payment.create({
    data: {
      amountPaise: 100_000,
      originalAmountPaise: 100_000,
      paymentMethod: "CARD",
      paymentIntent: `order_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      capturedAt: at ?? new Date(),
      createdAt: at ?? new Date(),
      legs: { create: { source: "CARD", amountPaise: 100_000 } },
      userId,
    },
    select: { id: true },
  });

type State = { referral: "VESTED" | "QUALIFYING" | "HELD" };
/** A friend's purchase at `paidAt` that earned the referrer ₹500.00. */
async function earned(
  paidAt: Date | undefined,
  { referral: status }: State = { referral: "VESTED" },
  referrerId?: string,
) {
  const userId = referrerId ?? (await seedUser()).userId;
  const friend = await seedUser();
  const vested = status === "VESTED";
  const code = await prisma.referralCode.upsert({
    where: { userId },
    create: {
      userId,
      code: `DB${randomUUID().slice(0, 10)}`,
      successfulReferrals: vested ? 1 : 0,
      totalEarnedPaise: vested ? REWARD : 0,
    },
    update: {
      successfulReferrals: { increment: vested ? 1 : 0 },
      totalEarnedPaise: { increment: vested ? REWARD : 0 },
    },
  });
  const referral = await prisma.referral.create({
    data: {
      referralCodeId: code.id,
      referredUserId: friend.userId,
      status,
      qualifiedAt: paidAt ?? new Date(),
      vestedAt: vested ? new Date() : null,
      qualifyingPaymentId: (await payment(friend.userId, paidAt)).id,
    },
  });
  const credit = await prisma.referralCredit.create({
    data: {
      userId,
      source: "REFERRAL_BONUS",
      state: vested ? "VESTED" : "PENDING",
      vestedAt: vested ? new Date() : null,
      referralId: referral.id,
      amountPaise: REWARD,
      remainingAmountPaise: REWARD,
      expiresAt: new Date(Date.now() + 90 * 86_400_000),
    },
  });
  if (vested) {
    await prisma.$transaction((tx) =>
      postLedgerTxn(tx, {
        idempotencyKey: `referral-vest:${credit.id}`,
        kind: "REFERRAL_CREDIT",
        description: "vested",
        postings: [
          {
            account: { kind: "PLATFORM_PROMO" },
            direction: "DEBIT",
            amountPaise: REWARD,
          },
          {
            account: { kind: "REFERRAL_CREDIT_LIABILITY" },
            direction: "CREDIT",
            amountPaise: REWARD,
          },
        ],
      }),
    );
  }
  return { userId, referralId: referral.id, creditId: credit.id };
}
const balance = async (userId: string) =>
  (await getUserCredits(userId)).totalAvailable;
const spend = async (userId: string, paise: number) => {
  const { id } = await payment(userId);
  const { creditsUsed } = await prisma.$transaction((tx) =>
    applyCreditsToPayment(userId, paise, tx, id),
  );
  return { paymentId: id, creditsUsed };
};
const job = () => runVestReferralCredits({ limit: 200 });
const creditOf = (id: string) =>
  prisma.referralCredit.findUniqueOrThrow({
    where: { id },
    select: {
      state: true,
      amountPaise: true,
      usedAmountPaise: true,
      remainingAmountPaise: true,
    },
  });
const mailOf = async (userId: string) =>
  (
    await prisma.emailOutbox.findMany({
      where: { deliveryUserId: userId },
      select: { subject: true },
    })
  ).map((m) => m.subject);
/** What the liability account holds, once the practice credit of earlier tests is gone. */
const settledLiability = async () => {
  goLive();
  await job();
  vi.unstubAllEnvs();
  return liability();
};
const liability = async () => {
  const rows = await prisma.$queryRaw<{ net: bigint }[]>`
    SELECT COALESCE(SUM(CASE WHEN le."direction" = 'CREDIT' THEN le."amountPaise" ELSE -le."amountPaise" END), 0)::bigint AS "net"
    FROM "LedgerEntry" le JOIN "LedgerAccount" la ON la."id" = le."accountId"
    WHERE la."kind" = 'REFERRAL_CREDIT_LIABILITY'`;
  return Number(rows[0].net);
};

it("nothing happens while no moment is set", async () => {
  const { userId, creditId } = await earned(BEFORE);
  await job();
  expect(await balance(userId)).toBe(REWARD);
  expect((await creditOf(creditId)).state).toBe("VESTED");
});

it("nothing happens before a moment that is set but still to come", async () => {
  const { userId, creditId } = await earned(BEFORE);
  const waiting = await earned(BEFORE, { referral: "QUALIFYING" });
  vi.stubEnv(
    "PAYMENTS_LIVE_FROM",
    wholeSecond(Date.now() + 3_600_000).toISOString(),
  );
  await job();
  expect(await balance(userId)).toBe(REWARD);
  expect((await creditOf(creditId)).state).toBe("VESTED");
  expect((await creditOf(waiting.creditId)).state).toBe("PENDING");
  expect(await mailOf(userId)).toEqual([]);
});

it("at the moment it can't be spent, before any job ran", async () => {
  const { userId } = await earned(BEFORE);
  goLive();
  expect(await balance(userId)).toBe(0);
  expect((await spend(userId, 20_000)).creditsUsed).toBe(0);
});

it("the job takes it back once: books in balance, one plain message, the referral closed", async () => {
  const before = await settledLiability();
  const first = await earned(BEFORE);
  const second = await earned(BEFORE, { referral: "VESTED" }, first.userId);
  goLive();
  expect(await hasVestReferralWork(prisma, new Date(), () => false)).toBe(true);
  await job();
  await job();

  for (const { creditId, referralId } of [first, second]) {
    expect(await creditOf(creditId)).toMatchObject({
      state: "VOID",
      remainingAmountPaise: 0,
    });
    expect(
      await prisma.referral.findUniqueOrThrow({ where: { id: referralId } }),
    ).toMatchObject({ status: "VOID", voidReason: "PRACTICE_PURCHASE" });
  }
  expect(await liability()).toBe(before);
  expect(await mailOf(first.userId)).toEqual([
    "Your ₹1,000.00 test referral credit was removed",
  ]);
  expect(
    await prisma.referralCode.findUniqueOrThrow({
      where: { userId: first.userId },
      select: { successfulReferrals: true, totalEarnedPaise: true },
    }),
  ).toMatchObject({ successfulReferrals: 0, totalEarnedPaise: 0 });
});

it("credit from a real purchase beside it stays and can be spent", async () => {
  const { userId } = await earned(BEFORE);
  const real = await earned(undefined, { referral: "VESTED" }, userId);
  goLive();
  expect(await balance(userId)).toBe(REWARD);
  await job();
  expect(await balance(userId)).toBe(REWARD);
  expect((await creditOf(real.creditId)).state).toBe("VESTED");
  expect((await spend(userId, 20_000)).creditsUsed).toBe(20_000);
});

it("partly spent, it loses only the rest; what a cancelled order gives back later stays gone", async () => {
  const before = await settledLiability();
  const { userId, creditId } = await earned(BEFORE);
  const order = await spend(userId, 20_000);
  goLive();
  await job();
  expect(await creditOf(creditId)).toMatchObject({
    state: "VOID",
    amountPaise: 20_000,
    usedAmountPaise: 20_000,
  });
  expect(await mailOf(userId)).toEqual([
    "Your ₹300.00 test referral credit was removed",
  ]);

  await prisma.$transaction((tx) =>
    reverseCreditsForPayment(order.paymentId, tx),
  );
  expect(await balance(userId)).toBe(0);
  expect(await liability()).toBe(before);
});

it("an order that holds all of it when the moment comes keeps it, and gives nothing back", async () => {
  const { userId, creditId } = await earned(BEFORE);
  const order = await spend(userId, REWARD);
  goLive();
  // Given back before the job ran: still not spendable, and the job finds it.
  await prisma.$transaction((tx) =>
    reverseCreditsForPayment(order.paymentId, tx),
  );
  expect(await balance(userId)).toBe(0);
  await job();
  expect((await creditOf(creditId)).state).toBe("VOID");
});

it("the total and the year's and week's caps lose the whole reward, though part of it moved to a new credit", async () => {
  const { userId, creditId } = await earned(BEFORE);
  const order = await spend(userId, 20_000);
  await earned(undefined, { referral: "VESTED" }, userId);
  const now = new Date();
  const monday = new Date(
    now.getTime() - ((now.getUTCDay() + 6) % 7) * 86_400_000,
  );
  await prisma.referralCode.update({
    where: { userId },
    data: {
      capYear: String(now.getUTCFullYear()),
      yearRewardPaise: 2 * REWARD,
      capWeek: monday.toISOString().slice(0, 10),
      weekVests: 2,
    },
  });
  // The practice credit expired, so what the expert's cancellation gives back becomes a new credit.
  await prisma.referralCredit.update({
    where: { id: creditId },
    data: { state: "EXPIRED", expiresAt: new Date(Date.now() - 1_000) },
  });
  const refund = await prisma.refund.create({
    data: {
      paymentId: order.paymentId,
      refundId: `rfnd_${randomUUID()}`,
      amountPaise: 100_000,
      status: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
      metadata: { initiatedByUserId: null },
    },
    select: { id: true },
  });
  await prisma.$transaction((tx) =>
    reverseCreditsForPayment(order.paymentId, tx, 100_000, 100_000, refund.id),
  );
  expect((await creditOf(creditId)).amountPaise).toBe(REWARD - 20_000);
  goLive();
  await job();
  expect(
    await prisma.referralCode.findUniqueOrThrow({
      where: { userId },
      select: {
        successfulReferrals: true,
        totalEarnedPaise: true,
        yearRewardPaise: true,
        weekVests: true,
      },
    }),
  ).toMatchObject({
    successfulReferrals: 1,
    totalEarnedPaise: REWARD,
    yearRewardPaise: REWARD,
    weekVests: 1,
  });
});

it.each(["QUALIFYING", "HELD"] as const)(
  "a %s referral from before the moment never vests after it, and nobody is told of credit they never had",
  async (referral) => {
    const { userId, referralId, creditId } = await earned(BEFORE, { referral });
    goLive();
    await job();
    expect(
      await prisma.referral.findUniqueOrThrow({ where: { id: referralId } }),
    ).toMatchObject({ status: "VOID", voidReason: "PRACTICE_PURCHASE" });
    expect((await creditOf(creditId)).state).toBe("VOID");
    expect(await mailOf(userId)).toEqual([]);
  },
);
