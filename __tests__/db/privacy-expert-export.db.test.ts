/**
 * @vitest-environment node
 *
 * The expert's part of a person's data file, on Postgres.
 */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import { buildPrivacyExport } from "../../lib/compliance/privacy-export";
import prisma from "../../lib/prisma";
import { seedUser } from "./seed";

async function expert(name: string) {
  const { userId } = await seedUser("USER", name);
  const domain = await prisma.expertiseDomain.create({
    data: { name: `db-tier-${randomUUID()}` },
  });
  const profile = await prisma.expertProfile.create({
    data: { userId, domainId: domain.id, scheduleType: "WEEKLY" },
  });
  return { userId, expertProfileId: profile.id };
}

it("holds what an expert offers and is paid by, their numbers cut to four, and nothing of another expert", async () => {
  const asha = await expert("Asha");
  const other = await expert("Ravi");
  for (const { expertProfileId } of [asha, other]) {
    const mine = expertProfileId === asha.expertProfileId;
    await prisma.consultationPlan.create({
      data: {
        expertProfileId,
        title: mine ? "Asha's hour" : "Ravi's hour",
        pricePaise: BigInt(150_000),
      },
    });
    await prisma.payoutAccount.create({
      data: {
        expertProfileId,
        provider: "RAZORPAY",
        accountType: "BANK_ACCOUNT",
        accountHolderName: mine ? "Asha Rao" : "Ravi Iyer",
        accountNumberLast4: "4321",
        razorpayFundAccId: `fa_${expertProfileId}`,
      },
    });
  }

  const file = await buildPrivacyExport(asha.userId);
  expect(file?.personalDataSummary.expertActivity).toMatchObject({
    consultationPlans: [{ title: "Asha's hour", pricePaise: 150_000 }],
    consultationPlansTruncated: false,
    payoutAccounts: [
      { accountHolderName: "Asha Rao", accountNumberLast4: "4321" },
    ],
    earnings: [],
  });
  const text = JSON.stringify(file);
  expect(text).not.toContain("Ravi");
  expect(text).not.toContain("fa_");
});

it("says when a list is cut", async () => {
  const { userId, expertProfileId } = await expert("Asha");
  await prisma.achievement.createMany({
    data: Array.from({ length: 201 }, (_, i) => ({
      expertProfileId,
      title: `Award ${i}`,
    })),
  });
  const file = await buildPrivacyExport(userId);
  expect(file?.personalDataSummary.expertActivity).toMatchObject({
    achievements: { length: 200 },
    achievementsTruncated: true,
  });
});

it("leaves the part out for somebody who is no expert", async () => {
  const { userId } = await seedUser();
  const file = await buildPrivacyExport(userId);
  expect(file?.personalDataSummary.expertActivity).toBeNull();
});
