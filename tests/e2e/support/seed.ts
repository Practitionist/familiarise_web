/** Writes the fixture in `people.ts` into an empty, migrated database. */
import { DayOfWeek, type PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";

import { buildSignupConsentArtifacts } from "../../../lib/compliance/dpdp";

import {
  EXPERT,
  FREE_PLAN,
  FREE_WEBINAR,
  HOST,
  LEARNER,
  PAID_PLAN,
  PASSWORD,
  SEAT_LEARNER,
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

/** A published webinar with one session ten days out, which its host is already seated on. */
async function scheduledWebinar(
  db: PrismaClient,
  host: { userId: string; expertProfileId: string },
) {
  const startsAt = new Date();
  startsAt.setUTCDate(startsAt.getUTCDate() + 10);
  startsAt.setUTCHours(12, 0, 0, 0);
  const endsAt = new Date(
    startsAt.getTime() + FREE_WEBINAR.durationInHours * 60 * 60 * 1000,
  );
  await db.webinarPlan.create({
    data: {
      ...FREE_WEBINAR,
      expertProfileId: host.expertProfileId,
      webinars: {
        create: {
          status: "SCHEDULED",
          appointment: {
            create: {
              appointmentType: "WEBINAR",
              occurrences: {
                create: {
                  ordinal: 1,
                  startsAt,
                  endsAt,
                  isTentative: false,
                  expertProfileId: host.expertProfileId,
                },
              },
              participants: {
                create: {
                  userId: host.userId,
                  role: "EXPERT",
                  status: "CONFIRMED",
                },
              },
            },
          },
        },
      },
    },
  });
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

  const seatLearner = await person(db, SEAT_LEARNER, passwordHash);
  await db.learnerProfile.create({ data: { userId: seatLearner.id } });

  const host = await person(db, HOST, passwordHash);
  const hostProfile = await db.expertProfile.create({
    data: {
      userId: host.id,
      domainId: domain.id,
      scheduleType: "WEEKLY",
      headline: "Portfolio mentor",
      isVerified: true,
      verificationStatus: "VERIFIED",
    },
  });
  await scheduledWebinar(db, {
    userId: host.id,
    expertProfileId: hostProfile.id,
  });
}
