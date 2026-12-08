import { faker } from "@faker-js/faker";
import prisma from "../../lib/prisma";

/**
 * Creates referral codes for seed users and some sample referrals + credits.
 */
export async function createReferralCodes() {
  console.log("Creating referral codes...");

  // The programme row with a dev budget, and the approved launch take rates (20 % / 10 %).
  await prisma.referralProgramConfig.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", monthlyBudgetPaise: 3_000_000 },
    update: {},
  });
  // Maker and checker are real accounts: both columns hold user ids.
  const [maker, checker] = await prisma.user.findMany({
    select: { id: true },
    orderBy: { email: "asc" },
    take: 2,
  });
  if (maker && checker && (await prisma.platformFeeSchedule.count()) === 0) {
    await prisma.platformFeeSchedule.create({
      data: {
        marketplaceBps: 2000,
        ownLinkBps: 1000,
        effectiveFrom: new Date("2026-01-01T00:00:00Z"),
        makerUserId: maker.id,
        checkerUserId: checker.id,
        approvedAt: new Date("2026-01-01T00:00:00Z"),
        reason: "Launch take rates",
      },
    });
  }

  // Get all users
  const users = await prisma.user.findMany({
    select: { id: true, name: true },
    take: 30,
  });

  if (users.length === 0) {
    console.log("No users found. Skipping referral codes.");
    return;
  }

  let codesCreated = 0;
  let referralsCreated = 0;
  let creditsCreated = 0;

  // Create referral codes for ~60% of users
  const usersWithCodes = users.slice(0, Math.ceil(users.length * 0.6));

  for (const user of usersWithCodes) {
    try {
      const namePart = (user.name ?? "user")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .slice(0, 8);
      const code = `${namePart}${faker.string.alphanumeric(4).toLowerCase()}`;

      await prisma.referralCode.create({
        data: {
          userId: user.id,
          code,
          isActive: true,
        },
      });
      codesCreated++;
    } catch {
      // Skip if user already has a referral code (unique constraint)
    }
  }

  // Create some referrals between users
  const referralCodes = await prisma.referralCode.findMany({
    take: 10,
  });

  const usersWithoutCodes = users.filter(
    (u) => !usersWithCodes.some((wc) => wc.id === u.id),
  );

  for (
    let i = 0;
    i < Math.min(referralCodes.length, usersWithoutCodes.length);
    i++
  ) {
    try {
      const status = faker.helpers.arrayElement([
        "SIGNED_UP",
        "VESTED",
      ] as const);

      await prisma.referral.create({
        data: {
          referralCodeId: referralCodes[i].id,
          referredUserId: usersWithoutCodes[i].id,
          status,
          ...(status === "VESTED"
            ? {
                qualifiedAt: faker.date.recent({ days: 14 }),
                qualifyingAction: "FIRST_PAID_BOOKING",
                vestedAt: faker.date.recent({ days: 7 }),
                referrerRewardAmountPaise: 50000,
                refereeRewardAmountPaise: 20000,
              }
            : {}),
        },
      });
      referralsCreated++;
    } catch {
      // Skip duplicates
    }
  }

  // Create some referral credits for users who earned rewards
  const rewardedReferrals = await prisma.referral.findMany({
    where: { status: "VESTED" },
    include: { referralCode: true },
  });

  // `remainingAmountPaise` is a stored derived column: it must always equal
  // `amountPaise - usedAmountPaise`. The seed used to pick a random remainingAmountPaise and
  // leave usedAmountPaise at its 0 default, which produced rows the runtime treats
  // as impossible — a credit showing less balance than it has consumed. Three
  // such rows were live on the shared database and blocked the
  // referral_credit_balance_consistent CHECK from applying.
  //
  // Derive usedAmountPaise from the chosen remaining instead, and stamp usedAt when
  // the credit is fully consumed, matching what reverseCreditsForPayment and
  // the checkout consumption path maintain.
  const seedCredit = (amount: number, remaining: number) => ({
    amountPaise: amount,
    usedAmountPaise: amount - remaining,
    remainingAmountPaise: remaining,
    ...(remaining === 0 ? { usedAt: faker.date.recent({ days: 30 }) } : {}),
  });

  for (const referral of rewardedReferrals) {
    try {
      // Credit for referrer
      await prisma.referralCredit.create({
        data: {
          userId: referral.referralCode.userId,
          ...seedCredit(50000, faker.helpers.arrayElement([50000, 30000, 0])),
          currency: "INR",
          source: "REFERRAL_BONUS",
          expiresAt: faker.date.soon({ days: 182 }),
        },
      });
      creditsCreated++;

      // Credit for referee
      await prisma.referralCredit.create({
        data: {
          userId: referral.referredUserId,
          ...seedCredit(20000, faker.helpers.arrayElement([20000, 10000, 0])),
          currency: "INR",
          source: "REFEREE_BONUS",
          expiresAt: faker.date.soon({ days: 182 }),
        },
      });
      creditsCreated++;
    } catch {
      // Skip
    }
  }

  console.log(
    `Created ${codesCreated} referral codes, ${referralsCreated} referrals, ${creditsCreated} credits`,
  );
}
