/** Writes the fixture in `people.ts` into an empty, migrated database. */
import { DayOfWeek, type Prisma, type PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";

import { buildSignupConsentArtifacts } from "../../../lib/compliance/dpdp";

import {
  APPROVED_PLAN,
  DECLINED_PLAN,
  EXPERT,
  FREE_PLAN,
  LEARNER,
  PAID_PLAN,
  PASSWORD,
  REQUEST_EXPERT,
  REQUESTING_LEARNER,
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

/** A verified expert, open every day from 09:30 to 21:30 in India (04:00 to 16:00 UTC). */
async function expertProfile(
  db: PrismaClient,
  data: Pick<
    Prisma.ExpertProfileUncheckedCreateInput,
    "userId" | "domainId" | "bookingMode" | "consultationPlans"
  >,
) {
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
      ...data,
      scheduleType: "WEEKLY",
      headline: "Career coach",
      description: "Helps you decide your next career step.",
      experience: 8,
      languages: ["English"],
      isVerified: true,
      verificationStatus: "VERIFIED",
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
}

export async function seed(db: PrismaClient): Promise<void> {
  if (!PASSWORD) {
    throw new Error("E2E_PASSWORD is unset: use scripts/dev/e2e-local.sh.");
  }
  const passwordHash = await bcrypt.hash(PASSWORD, 10);

  for (const who of [LEARNER, REQUESTING_LEARNER]) {
    const learner = await person(db, who, passwordHash);
    await db.learnerProfile.create({ data: { userId: learner.id } });
  }

  const domain = await db.expertiseDomain.create({ data: { name: "Career" } });

  const expert = await person(db, EXPERT, passwordHash);
  await expertProfile(db, {
    userId: expert.id,
    domainId: domain.id,
    consultationPlans: { create: [PAID_PLAN, FREE_PLAN] },
  });

  const requestExpert = await person(db, REQUEST_EXPERT, passwordHash);
  await expertProfile(db, {
    userId: requestExpert.id,
    domainId: domain.id,
    bookingMode: "REQUEST",
    consultationPlans: { create: [APPROVED_PLAN, DECLINED_PLAN] },
  });
}
