/**
 * What a referrer is told when a referral won't pay and when credit is about to end, on real Postgres: one email each,
 * staged with the change it reports, and never why a referral was refused.
 */
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { POST as decideHeld } from "../../../app/api/admin/referrals/held/[referralId]/route";
import prisma from "../../../lib/prisma";
import { warnOfExpiringCredit } from "../../../lib/referrals/expiring-credit";
import { settleQualifyingReferral } from "../../../lib/referrals/vesting";
import { post, signInAs } from "../harness-operator";
import { seedUser } from "../seed";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);

const mailsTo = async (userId: string) =>
  prisma.emailOutbox.findMany({
    where: { deliveryUserId: userId, emailType: { startsWith: "REFERRAL_" } },
    orderBy: { createdAt: "asc" },
    select: { emailType: true, subject: true },
  });

// One row for the whole database, which other suites create themselves.
afterEach(() => prisma.referralProgramConfig.deleteMany());

/** A referral whose friend's purchase was charged back, or none at all. */
async function seedReferral(status: "QUALIFYING" | "HELD", bought = true) {
  const referrer = await seedUser();
  const friend = await seedUser();
  await prisma.user.update({
    where: { id: friend.userId },
    data: { name: "Dev Shah" },
  });
  await prisma.referralProgramConfig.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", monthlyBudgetPaise: 500_000 },
    update: {},
  });
  const code = await prisma.referralCode.create({
    data: { userId: referrer.userId, code: `DB${randomUUID().slice(0, 10)}` },
  });
  const payment = await prisma.payment.create({
    data: {
      amountPaise: 118_000,
      originalAmountPaise: 118_000,
      paymentMethod: "CARD",
      paymentIntent: `order_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      capturedAt: new Date(),
      legs: { create: { source: "CARD", amountPaise: 118_000 } },
      userId: friend.userId,
      disputes: {
        create: {
          disputeId: `disp_${randomUUID().slice(0, 14)}`,
          amountPaise: 118_000,
          reason: "fraudulent",
          status: "LOST",
          paymentGateway: "RAZORPAY",
        },
      },
    },
  });
  const { id } = await prisma.referral.create({
    data: {
      referralCodeId: code.id,
      referredUserId: friend.userId,
      status,
      qualifiedAt: new Date("2020-01-01T00:00:00Z"),
      ...(bought && { qualifyingPaymentId: payment.id }),
      ...(status === "HELD" && { heldAt: new Date(), heldReason: "SAME_IP" }),
    },
  });
  return { id, referrerId: referrer.userId };
}

it("a referral whose purchase was charged back tells its referrer once, and not why", async () => {
  const { id, referrerId } = await seedReferral("QUALIFYING");
  expect(await settleQualifyingReferral(id)).toBe("VOIDED");
  expect(await settleQualifyingReferral(id)).toBe("SKIPPED");
  const mails = await mailsTo(referrerId);
  expect(mails).toMatchObject([
    {
      emailType: "REFERRAL_VOIDED",
      subject: "Your referral of Dev Shah didn’t count",
    },
  ]);
});

it("a referral that never led to a purchase ends without an email", async () => {
  const { id, referrerId } = await seedReferral("QUALIFYING", false);
  expect(await settleQualifyingReferral(id)).toBe("VOIDED");
  expect(await mailsTo(referrerId)).toEqual([]);
});

it("an admin's refusal of a held referral tells its referrer, and a release tells nobody", async () => {
  await signInAs("ADMIN");
  const [refused, released] = [
    await seedReferral("HELD"),
    await seedReferral("HELD"),
  ];
  const decide = (referralId: string, decision: string) =>
    decideHeld(post({ decision }), { params: Promise.resolve({ referralId }) });
  expect((await decide(refused.id, "VOID")).status).toBe(200);
  expect((await decide(released.id, "RELEASE")).status).toBe(200);
  expect(await mailsTo(refused.referrerId)).toMatchObject([
    { emailType: "REFERRAL_VOIDED" },
  ]);
  expect(await mailsTo(released.referrerId)).toEqual([]);
});

it("credit that ends between the 8th and the next 8th is announced once, added up, with its first day", async () => {
  const { userId } = await seedUser();
  const { userId: other } = await seedUser();
  const credit = (owner: string, day: string, remaining: number) =>
    prisma.referralCredit.create({
      data: {
        userId: owner,
        source: "REFERRAL_BONUS",
        state: "VESTED",
        amountPaise: 30_000,
        remainingAmountPaise: remaining,
        usedAmountPaise: 30_000 - remaining,
        expiresAt: new Date(`${day}T06:30:00Z`),
      },
    });
  await credit(userId, "2031-03-20", 30_000);
  await credit(userId, "2031-04-05", 12_000);
  await credit(userId, "2031-03-25", 0);
  await credit(userId, "2031-04-20", 30_000);
  await credit(other, "2031-03-05", 30_000);
  const run = new Date("2031-03-01T04:00:00Z");
  await warnOfExpiringCredit(run);
  await warnOfExpiringCredit(new Date(run.getTime() + 3_600_000));
  const mails = await mailsTo(userId);
  expect(mails).toMatchObject([
    {
      emailType: "REFERRAL_CREDIT_EXPIRING",
      subject: "₹420.00 of your referral credit ends soon",
    },
  ]);
  expect(await mailsTo(other)).toEqual([]);
  // The next month's run covers the rest, and only the rest.
  await warnOfExpiringCredit(new Date("2031-04-01T04:00:00Z"));
  expect(await mailsTo(userId)).toMatchObject([
    {},
    { subject: "₹300.00 of your referral credit ends soon" },
  ]);
});
