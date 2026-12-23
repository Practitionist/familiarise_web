/** Writes the fixture in `people.ts` into an empty, migrated database. */
import { type BookingMode, DayOfWeek, type PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";
import { symmetricEncrypt } from "better-auth/crypto";

import { buildSignupConsentArtifacts } from "../../../lib/compliance/dpdp";

import { AUTH_SECRET } from "./local-env";
import {
  APPROVED_PLAN,
  ASKING_LEARNER,
  DECLINED_PLAN,
  EXPERT,
  FREE_PLAN,
  HOURS_EXPERT,
  HOURS_PLAN,
  LEARNER,
  MOVABLE_PLAN,
  MOVING_EXPERT,
  MOVING_LEARNER,
  PAID_PLAN,
  PASSWORD,
  REQUEST_EXPERT,
  REQUESTING_LEARNER,
  STAFF,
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

/** A staff account with its authenticator enrolled, stored the way Better Auth stores it. */
export async function seedStaff(
  db: PrismaClient,
  who: typeof STAFF,
  passwordHash: string,
) {
  const user = await person(db, who, passwordHash);
  await db.user.update({
    where: { id: user.id },
    data: { role: "STAFF", twoFactorEnabled: true },
  });
  await db.staffProfile.create({ data: { userId: user.id } });
  const encrypt = (data: string) =>
    symmetricEncrypt({ key: AUTH_SECRET, data });
  await db.twoFactor.create({
    data: {
      userId: user.id,
      secret: await encrypt(who.totpSecret),
      backupCodes: await encrypt("[]"),
    },
  });
}

/** The same local hours in India on each of these days. */
const openOn = (days: DayOfWeek[], fromHour: number, toHour: number) =>
  days.map((day) => ({
    startDay: day,
    endDay: day,
    startTimeUtc: fromHour * 60 - 330,
    endTimeUtc: toHour * 60 - 330,
    utcOffsetMinutes: 330,
    timezone: "Asia/Kolkata",
    localStartDay: day,
    localEndDay: day,
    localStartMinutes: fromHour * 60,
    localEndMinutes: toHour * 60,
  }));
const EVERY_DAY = openOn(Object.values(DayOfWeek), 9.5, 21.5);

/** A verified expert with these plans, open every day from 09:30 to 21:30 in India unless told otherwise. */
async function verifiedExpert(
  db: PrismaClient,
  who: { name: string; email: string },
  passwordHash: string,
  domainId: string,
  plans: (typeof PAID_PLAN)[],
  {
    windows = EVERY_DAY,
    bookingMode,
  }: { windows?: typeof EVERY_DAY; bookingMode?: BookingMode } = {},
) {
  const user = await person(db, who, passwordHash);
  await db.expertProfile.create({
    data: {
      userId: user.id,
      domainId,
      bookingMode,
      scheduleType: "WEEKLY",
      headline: "Career coach",
      description: "Helps you decide your next career step.",
      experience: 8,
      languages: ["English"],
      isVerified: true,
      verificationStatus: "VERIFIED",
      consultationPlans: { create: plans },
      availabilityWindowsWeekly: { create: windows },
    },
  });
}

export async function seed(db: PrismaClient): Promise<void> {
  if (!PASSWORD) {
    throw new Error("E2E_PASSWORD is unset: use scripts/dev/e2e-local.sh.");
  }
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  await seedStaff(db, STAFF, passwordHash);

  for (const who of [
    LEARNER,
    MOVING_LEARNER,
    REQUESTING_LEARNER,
    ASKING_LEARNER,
  ]) {
    const learner = await person(db, who, passwordHash);
    await db.learnerProfile.create({ data: { userId: learner.id } });
  }

  const domain = await db.expertiseDomain.create({ data: { name: "Career" } });
  await verifiedExpert(db, EXPERT, passwordHash, domain.id, [
    PAID_PLAN,
    FREE_PLAN,
  ]);
  await verifiedExpert(db, MOVING_EXPERT, passwordHash, domain.id, [
    MOVABLE_PLAN,
  ]);
  await verifiedExpert(
    db,
    HOURS_EXPERT,
    passwordHash,
    domain.id,
    [HOURS_PLAN],
    { windows: openOn([DayOfWeek.MONDAY, DayOfWeek.WEDNESDAY], 10, 12) },
  );
  await verifiedExpert(
    db,
    REQUEST_EXPERT,
    passwordHash,
    domain.id,
    [APPROVED_PLAN, DECLINED_PLAN],
    { bookingMode: "REQUEST" },
  );
}
