/** Writes the fixture in `people.ts` into an empty, migrated database. */
import { DayOfWeek, type PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";

import { buildSignupConsentArtifacts } from "../../../lib/compliance/dpdp";

import {
  EXPERT,
  FREE_PLAN,
  HOURS_EXPERT,
  HOURS_PLAN,
  LEARNER,
  PAID_PLAN,
  PASSWORD,
} from "./people";

/** A signed-up, verified, onboarded account with a password and the consents sign-up records. */
async function person(
  db: PrismaClient,
  { name, email }: { name: string; email: string },
  passwordHash: string,
) {
  const now = new Date();
  const user = await db.user.create({
    data: {
      name,
      email,
      emailVerified: true,
      onboardingCompleted: true,
      timezone: "Asia/Kolkata",
      termsAcceptedAt: now,
      privacyAcceptedAt: now,
      adultConfirmedAt: now,
    },
  });
  await db.account.create({
    data: {
      userId: user.id,
      accountId: user.id,
      providerId: "credential",
      password: passwordHash,
    },
  });
  // Without the booking consent nobody can buy the expert's time.
  for (const data of buildSignupConsentArtifacts(user.id)) {
    await db.consentArtifact.create({ data });
  }
  return user;
}

export async function seed(db: PrismaClient): Promise<void> {
  if (!PASSWORD) {
    throw new Error("E2E_PASSWORD is unset: use scripts/dev/e2e-local.sh.");
  }
  const passwordHash = await bcrypt.hash(PASSWORD, 10);

  const learner = await person(db, LEARNER, passwordHash);
  await db.learnerProfile.create({ data: { userId: learner.id } });

  const expert = await person(db, EXPERT, passwordHash);
  const domain = await db.expertiseDomain.create({ data: { name: "Career" } });
  // Open every day, 09:30 to 21:30 in India (04:00 to 16:00 UTC).
  const hours = {
    startTimeUtc: 4 * 60,
    endTimeUtc: 16 * 60,
    utcOffsetMinutes: 0,
    timezone: "UTC",
    localStartMinutes: 4 * 60,
    localEndMinutes: 16 * 60,
  };
  await db.expertProfile.create({
    data: {
      userId: expert.id,
      domainId: domain.id,
      scheduleType: "WEEKLY",
      headline: "Career coach",
      description: "Helps you decide your next career step.",
      experience: 8,
      languages: ["English"],
      isVerified: true,
      verificationStatus: "VERIFIED",
      consultationPlans: { create: [PAID_PLAN, FREE_PLAN] },
      availabilityWindowsWeekly: {
        create: Object.values(DayOfWeek).map((day) => ({
          ...hours,
          startDay: day,
          endDay: day,
          localStartDay: day,
          localEndDay: day,
        })),
      },
    },
  });

  const hoursExpert = await person(db, HOURS_EXPERT, passwordHash);
  // Monday and Wednesday, 10:00 to 12:00 in India (04:30 to 06:30 UTC).
  const mornings = {
    startTimeUtc: 4 * 60 + 30,
    endTimeUtc: 6 * 60 + 30,
    utcOffsetMinutes: 330,
    timezone: "Asia/Kolkata",
    localStartMinutes: 10 * 60,
    localEndMinutes: 12 * 60,
  };
  await db.expertProfile.create({
    data: {
      userId: hoursExpert.id,
      domainId: domain.id,
      scheduleType: "WEEKLY",
      headline: "Portfolio coach",
      description: "Reviews your portfolio with you.",
      experience: 6,
      languages: ["English"],
      isVerified: true,
      verificationStatus: "VERIFIED",
      consultationPlans: { create: [HOURS_PLAN] },
      availabilityWindowsWeekly: {
        create: [DayOfWeek.MONDAY, DayOfWeek.WEDNESDAY].map((day) => ({
          ...mornings,
          startDay: day,
          endDay: day,
          localStartDay: day,
          localEndDay: day,
        })),
      },
    },
  });
}
