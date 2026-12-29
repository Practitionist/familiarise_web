/** Writes the fixture in `people.ts` into an empty, migrated database. */
import {
  type BookingMode,
  DayOfWeek,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";
import bcrypt from "bcrypt";
import { symmetricEncrypt } from "better-auth/crypto";

import { buildSignupConsentArtifacts } from "../../../lib/compliance/dpdp";

import { AUTH_SECRET } from "./local-env";
import {
  ADMIN,
  APPROVED_PLAN,
  ASKING_LEARNER,
  BUYING_LEARNER,
  CLASS_BUYER,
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
  MENTEE,
  MENTOR,
  MOVABLE_PLAN,
  MOVING_EXPERT,
  MOVING_LEARNER,
  NOTICES_LEARNER,
  ORG_OWNER,
  ORGANISATION,
  PAID_CLASS,
  PAID_CLASS_HOST,
  PAID_EXPERT,
  PAID_MENTORSHIP,
  PAID_PLAN,
  PAID_REQUEST_EXPERT,
  PAID_REQUEST_PLAN,
  PAID_WEBINAR,
  PAID_WEBINAR_HOST,
  PASSWORD,
  PROFILE_EXPERT,
  PROFILE_PLAN,
  REFUNDABLE_PLAN,
  REQUEST_BUYER,
  REQUEST_EXPERT,
  REQUESTING_LEARNER,
  SSO_ORGANISATION,
  SSO_OWNER,
  TRIAL_EXPERT,
  TRIAL_LEARNER,
  TRIAL_PLAN,
  UNONBOARDED_LEARNER,
  WEBINAR_BUYER,
  WEBINAR_HOST,
  WEBINAR_LEARNER,
  STAFF,
} from "./people";
import { seedOrganisations } from "./seed-organisations";

type Person = { name: string; email: string; phone?: string };

/** A verified account with a password and the consents sign-up records, onboarded unless told otherwise. */
async function person(
  db: PrismaClient,
  { name, email, phone }: Person,
  passwordHash: string,
  { onboarded = true }: { onboarded?: boolean } = {},
) {
  const now = new Date();
  const user = await db.user.create({
    data: {
      name,
      email,
      phone,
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

/** An operator's account with its authenticator enrolled, stored the way Better Auth stores it. */
async function seedOperator(
  db: PrismaClient,
  who: typeof STAFF,
  role: "ADMIN" | "STAFF",
  passwordHash: string,
) {
  const user = await person(db, who, passwordHash);
  await db.user.update({
    where: { id: user.id },
    data: { role, twoFactorEnabled: true },
  });
  const profile = { data: { userId: user.id } };
  await (role === "ADMIN"
    ? db.adminProfile.create(profile)
    : db.staffProfile.create(profile));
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
    mentorshipPlans?: Prisma.MentorshipPlanCreateWithoutExpertProfileInput[];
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

const HOUR_MS = 60 * 60 * 1000;
/** Soon enough that a learner's leave no longer returns everything, and late enough to outlast the run. */
const halfADayFromNow = () => new Date(Date.now() + 12 * HOUR_MS);

/** 12:00 UTC, which is 17:30 in India, this many days from now. */
function daysFromNow(days: number, minutes = 0): Date {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + days);
  day.setUTCHours(12, minutes, 0, 0);
  return day;
}

/** A published webinar with one session, which its host is already seated on. */
async function publishedWebinar(
  db: PrismaClient,
  host: { id: string; userId: string },
  plan: typeof FREE_WEBINAR,
  startsAt: Date,
) {
  const endsAt = new Date(startsAt.getTime() + plan.durationInHours * HOUR_MS);
  await db.webinarPlan.create({
    data: {
      ...plan,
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

/** A published class with every session placed, a week apart. */
async function publishedClass(
  db: PrismaClient,
  host: { id: string; userId: string },
  terms: typeof FREE_CLASS,
  first: Date,
) {
  const sessions = Array.from({ length: terms.totalSessions }, (_, i) => {
    const startsAt = new Date(first.getTime() + i * 7 * 24 * HOUR_MS);
    return {
      ordinal: i + 1,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      expertProfileId: host.id,
    };
  });
  const plan = await db.classPlan.create({
    data: {
      ...terms,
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
  await seedOperator(db, STAFF, "STAFF", passwordHash);
  await seedOperator(db, ADMIN, "ADMIN", passwordHash);

  const learner = async (who: Person) => {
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
    CLASS_BUYER,
    WEBINAR_BUYER,
    MENTEE,
    REQUEST_BUYER,
  ]) {
    await learner(who);
  }
  await person(db, UNONBOARDED_LEARNER, passwordHash, { onboarded: false });

  // Sponsor-only organisations, which need no feature flag.
  for (const [organisation, who] of [
    [ORGANISATION, ORG_OWNER],
    [SSO_ORGANISATION, SSO_OWNER],
  ] as const) {
    const owner = await learner(who);
    await db.organization.create({
      data: {
        ...organisation,
        status: "ACTIVE",
        canSponsor: true,
        canHost: false,
        orgMemberships: { create: { userId: owner.id, role: "OWNER" } },
      },
    });
  }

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
  await verifiedExpert(db, MENTOR, passwordHash, domain.id, [], {
    mentorshipPlans: [PAID_MENTORSHIP],
  });
  await verifiedExpert(
    db,
    PAID_REQUEST_EXPERT,
    passwordHash,
    domain.id,
    [PAID_REQUEST_PLAN],
    { bookingMode: "REQUEST" },
  );
  const host = (who: Person) =>
    verifiedExpert(db, who, passwordHash, domain.id, []);
  await publishedWebinar(
    db,
    await host(WEBINAR_HOST),
    FREE_WEBINAR,
    daysFromNow(10),
  );
  await publishedClass(
    db,
    await host(CLASS_HOST),
    FREE_CLASS,
    daysFromNow(7, 30),
  );
  await publishedWebinar(
    db,
    await host(PAID_WEBINAR_HOST),
    PAID_WEBINAR,
    halfADayFromNow(),
  );
  await publishedClass(
    db,
    await host(PAID_CLASS_HOST),
    PAID_CLASS,
    halfADayFromNow(),
  );

  await seedOrganisations(db, {
    learner,
    expert: (who, plan) =>
      verifiedExpert(db, who, passwordHash, domain.id, [plan]),
  });
}
