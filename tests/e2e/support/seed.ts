/** Writes the fixture in `people.ts` into an empty, migrated database. */
import { type BookingMode, DayOfWeek, type PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";
import { symmetricEncrypt } from "better-auth/crypto";

import { buildSignupConsentArtifacts } from "../../../lib/compliance/dpdp";

import { AUTH_SECRET } from "./local-env";
import {
  APPROVED_PLAN,
  ASKING_LEARNER,
  BUYING_LEARNER,
  CLASS_HOST,
  CLASS_LEARNER,
  DECLINED_PLAN,
  EXPERT,
  FREE_CLASS,
  FREE_PLAN,
  FREE_WEBINAR,
  HOURS_EXPERT,
  HOURS_PLAN,
  INVITEE,
  LEARNER,
  MOVABLE_PLAN,
  MOVING_EXPERT,
  MOVING_LEARNER,
  NOTICES_LEARNER,
  ORG_OWNER,
  ORGANISATION,
  PAID_EXPERT,
  PAID_PLAN,
  PASSWORD,
  PROFILE_EXPERT,
  PROFILE_PLAN,
  REFUNDABLE_PLAN,
  REQUEST_EXPERT,
  REQUESTING_LEARNER,
  TRIAL_EXPERT,
  TRIAL_LEARNER,
  TRIAL_PLAN,
  UNONBOARDED_LEARNER,
  WEBINAR_HOST,
  WEBINAR_LEARNER,
  STAFF,
} from "./people";

/** A verified account with a password and the consents sign-up records, onboarded unless told otherwise. */
async function person(
  db: PrismaClient,
  { name, email }: { name: string; email: string },
  passwordHash: string,
  { onboarded = true }: { onboarded?: boolean } = {},
) {
  const now = new Date();
  const user = await db.user.create({
    data: {
      name,
      email,
      emailVerified: true,
      ...(onboarded && {
        onboardingCompleted: true,
        timezone: "Asia/Kolkata",
        termsAcceptedAt: now,
        privacyAcceptedAt: now,
        adultConfirmedAt: now,
      }),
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
async function seedStaff(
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
    mentorshipPlans = [],
  }: {
    windows?: typeof EVERY_DAY;
    bookingMode?: BookingMode;
    mentorshipPlans?: (typeof TRIAL_PLAN)[];
  } = {},
) {
  const user = await person(db, who, passwordHash);
  return db.expertProfile.create({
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
      mentorshipPlans: { create: mentorshipPlans },
      availabilityWindowsWeekly: { create: windows },
    },
  });
}

/** A published webinar with one session ten days out, which its host is already seated on. */
async function freeWebinar(
  db: PrismaClient,
  host: { id: string; userId: string },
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
      expertProfileId: host.id,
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
                  expertProfileId: host.id,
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

/** A published class with every session placed, a week apart from next week at 18:00 in India. */
async function freeClass(
  db: PrismaClient,
  host: { id: string; userId: string },
) {
  const first = new Date();
  first.setUTCHours(12, 30, 0, 0);
  const hourMs = 60 * 60 * 1000;
  const sessions = Array.from({ length: FREE_CLASS.totalSessions }, (_, i) => {
    const startsAt = new Date(first.getTime() + (i + 1) * 7 * 24 * hourMs);
    return {
      ordinal: i + 1,
      startsAt,
      endsAt: new Date(startsAt.getTime() + hourMs),
      expertProfileId: host.id,
    };
  });
  const plan = await db.classPlan.create({
    data: {
      ...FREE_CLASS,
      description: "Practise speaking to a room, a little every week.",
      expertProfileId: host.id,
    },
  });
  await db.appointment.create({
    data: {
      appointmentType: "CLASS",
      class: {
        create: {
          classPlanId: plan.id,
          schedulingPeriodStartsAt: sessions[0].startsAt,
          schedulingPeriodEndsAt: sessions.at(-1)?.endsAt,
        },
      },
      occurrences: { create: sessions },
      participants: {
        create: { userId: host.userId, role: "EXPERT", status: "CONFIRMED" },
      },
    },
  });
}

export async function seed(db: PrismaClient): Promise<void> {
  if (!PASSWORD) {
    throw new Error("E2E_PASSWORD is unset: use scripts/dev/e2e-local.sh.");
  }
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  await seedStaff(db, STAFF, passwordHash);

  const learner = async (who: { name: string; email: string }) => {
    const user = await person(db, who, passwordHash);
    await db.learnerProfile.create({ data: { userId: user.id } });
    return user;
  };
  for (const who of [
    LEARNER,
    MOVING_LEARNER,
    REQUESTING_LEARNER,
    TRIAL_LEARNER,
    NOTICES_LEARNER,
    WEBINAR_LEARNER,
    CLASS_LEARNER,
    INVITEE,
    ASKING_LEARNER,
    BUYING_LEARNER,
  ]) {
    await learner(who);
  }
  await person(db, UNONBOARDED_LEARNER, passwordHash, { onboarded: false });

  // A sponsor-only organisation, which needs no feature flag.
  const owner = await learner(ORG_OWNER);
  await db.organization.create({
    data: {
      ...ORGANISATION,
      status: "ACTIVE",
      canSponsor: true,
      canHost: false,
      orgMemberships: { create: { userId: owner.id, role: "OWNER" } },
    },
  });

  const domain = await db.expertiseDomain.create({ data: { name: "Career" } });
  await verifiedExpert(db, EXPERT, passwordHash, domain.id, [
    PAID_PLAN,
    FREE_PLAN,
  ]);
  await verifiedExpert(db, PAID_EXPERT, passwordHash, domain.id, [
    REFUNDABLE_PLAN,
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
  await verifiedExpert(db, TRIAL_EXPERT, passwordHash, domain.id, [], {
    mentorshipPlans: [TRIAL_PLAN],
  });
  await verifiedExpert(db, PROFILE_EXPERT, passwordHash, domain.id, [
    PROFILE_PLAN,
  ]);
  await freeWebinar(
    db,
    await verifiedExpert(db, WEBINAR_HOST, passwordHash, domain.id, []),
  );
  await freeClass(
    db,
    await verifiedExpert(db, CLASS_HOST, passwordHash, domain.id, []),
  );
}
