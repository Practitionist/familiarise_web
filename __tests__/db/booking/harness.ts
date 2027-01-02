/** Booking seeds and a mid-transaction barrier for the database tier; every row is UUID-scoped. */
import { randomUUID } from "node:crypto";
import {
  Prisma,
  type AppointmentStatus,
  type BookingSource,
  type OccurrenceCompletionStatus,
  type ParticipantStatus,
  type PaymentStatus,
} from "@prisma/client";
import { buildPaymentMetadata } from "../../../lib/payments/checkout/schema";
import prisma, { type Tx } from "../../../lib/prisma";
import { seedUser } from "../seed";

export const HOUR_MS = 3_600_000;

/** The clock a suite dates its fixtures from, read once so a run across midnight UTC keeps one set of days. */
const suiteStartedAt = Date.now();

/** A future, half-hour-aligned instant `days` ahead of the suite's start at `hourUtc`:00. */
export function futureAt(days: number, hourUtc: number, minute = 0): Date {
  const d = new Date(suiteStartedAt);
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(hourUtc, minute, 0, 0);
  return d;
}

/** A verified expert: only a verified expert takes a new booking or payment. */
export async function seedHost() {
  const { userId } = await seedUser("USER", "expert");
  const domain = await prisma.expertiseDomain.create({
    data: { name: `db-tier-${randomUUID()}` },
  });
  const profile = await prisma.expertProfile.create({
    data: {
      userId,
      domainId: domain.id,
      scheduleType: "WEEKLY",
      verificationStatus: "VERIFIED",
    },
  });
  return { userId, expertProfileId: profile.id };
}
export type SeededHost = Awaited<ReturnType<typeof seedHost>>;

export async function seedLearner() {
  const { userId } = await seedUser("USER", "learner");
  const profile = await prisma.learnerProfile.create({ data: { userId } });
  return { userId, learnerProfileId: profile.id };
}
export type SeededLearner = Awaited<ReturnType<typeof seedLearner>>;

/** A dual-role user: an expert who also books other experts as a client. */
export async function seedDualRole() {
  const host = await seedHost();
  const profile = await prisma.learnerProfile.create({
    data: { userId: host.userId },
  });
  return { ...host, learnerProfileId: profile.id };
}

type HoldShape = {
  status: AppointmentStatus;
  bookingSource?: BookingSource;
  isTentative: boolean;
  completionStatus?: OccurrenceCompletionStatus;
  deletedAt?: Date | null;
  participantStatus?: ParticipantStatus;
  payment?: { status: PaymentStatus; expiresAt?: Date | null; amount?: number };
};

/**
 * One consultation (or mentorship) with one occurrence on the host's
 * calendar, both parties seated, and an optional payment.
 */
export async function seedOneToOne(
  kind: "consultation" | "mentorship",
  host: SeededHost,
  learner: SeededLearner,
  window: { startsAt: Date; endsAt: Date },
  shape: HoldShape,
) {
  const price = BigInt(shape.payment?.amount ?? 100_000);
  let consultationId: string | null = null;
  let mentorshipId: string | null = null;
  let planId: string;
  if (kind === "consultation") {
    const plan = await prisma.consultationPlan.create({
      data: {
        title: "Database tier consultation",
        pricePaise: price,
        expertProfileId: host.expertProfileId,
      },
    });
    planId = plan.id;
    const row = await prisma.consultation.create({
      data: {
        consultationPlanId: plan.id,
        requestedById: learner.learnerProfileId,
        status: shape.status,
        bookingSource: shape.bookingSource ?? "DIRECT_CHECKOUT",
      },
    });
    consultationId = row.id;
  } else {
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Database tier subscription",
        pricePaise: price,
        expertProfileId: host.expertProfileId,
      },
    });
    planId = plan.id;
    const row = await prisma.mentorship.create({
      data: {
        mentorshipPlanId: plan.id,
        requestedById: learner.learnerProfileId,
        status: shape.status,
        bookingSource: shape.bookingSource ?? "DIRECT_CHECKOUT",
        schedulingPeriodStartsAt: new Date(window.startsAt.getTime() - HOUR_MS),
        schedulingPeriodEndsAt: new Date(
          window.endsAt.getTime() + 30 * 24 * HOUR_MS,
        ),
      },
    });
    mentorshipId = row.id;
  }
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: kind === "consultation" ? "CONSULTATION" : "MENTORSHIP",
      consultationId,
      mentorshipId,
    },
  });
  const occurrence = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      startsAt: window.startsAt,
      endsAt: window.endsAt,
      isTentative: shape.isTentative,
      expertProfileId: host.expertProfileId,
      completionStatus: shape.completionStatus ?? "SCHEDULED",
      deletedAt: shape.deletedAt ?? null,
    },
  });
  const seat =
    shape.participantStatus ?? (shape.isTentative ? "HELD" : "CONFIRMED");
  // A 1:1 booking seats both parties before its session starts, as checkout does;
  // a day ahead, so a fixture that later moves the session back by hours keeps it so.
  const bookedAt = new Date(
    Math.min(Date.now(), window.startsAt.getTime() - 24 * HOUR_MS),
  );
  await prisma.appointmentParticipant.createMany({
    data: [
      {
        appointmentId: appointment.id,
        userId: host.userId,
        role: "EXPERT",
        status: seat,
        createdAt: bookedAt,
      },
      {
        appointmentId: appointment.id,
        userId: learner.userId,
        role: "LEARNER",
        status: seat,
        createdAt: bookedAt,
      },
    ],
  });
  const payment = shape.payment
    ? await prisma.payment.create({
        data: {
          amountPaise: price,
          originalAmountPaise: price,
          paymentMethod: "CARD",
          paymentIntent: `order_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          paymentStatus: shape.payment.status,
          userId: learner.userId,
          appointmentId: appointment.id,
          isMockPayment: true,
          // The legs trigger needs the funding split in the same commit.
          legs: { create: [{ source: "CARD", amountPaise: price }] },
          expiresAt:
            shape.payment.expiresAt === undefined
              ? new Date(Date.now() + 30 * 60_000)
              : shape.payment.expiresAt,
        },
      })
    : null;
  return {
    appointmentId: appointment.id,
    occurrenceId: occurrence.id,
    consultationId,
    mentorshipId,
    planId,
    payment,
    /** The notes checkout sends to the gateway for this booking, as the capture reads them back. */
    captureMetadata: buildPaymentMetadata(
      {
        planId,
        paymentGateway: "RAZORPAY",
        ...(kind === "consultation"
          ? {
              appointmentType: "CONSULTATION",
              startsAt: window.startsAt.toISOString(),
              endsAt: window.endsAt.toISOString(),
            }
          : {
              appointmentType: "MENTORSHIP",
              schedulingPeriodStartsAt: window.startsAt.toISOString(),
            }),
      },
      learner.userId,
    ),
  };
}

/**
 * A paid mentorship (by default 2 sessions a week for a month) whose first
 * cycle is not placed yet: the plan, the wrapper with both participants, and
 * a captured card payment.
 */
export async function seedPaidMentorship(
  host: SeededHost,
  subscriber: SeededLearner,
  periodStart: Date,
  shape: {
    sessionsPerWeek?: number;
    totalSessions?: number;
    firstCycleDays?: number;
  } = {},
) {
  const { sessionsPerWeek = 2, totalSessions = 8, firstCycleDays = 30 } = shape;
  const price = BigInt(400_000);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Database tier subscription",
      pricePaise: price,
      expertProfileId: host.expertProfileId,
      sessionsPerWeek,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions,
    },
  });
  const mentorship = await prisma.mentorship.create({
    data: {
      mentorshipPlanId: plan.id,
      requestedById: subscriber.learnerProfileId,
      status: "PENDING",
      bookingSource: "DIRECT_CHECKOUT",
      schedulingPeriodStartsAt: periodStart,
      schedulingPeriodEndsAt: new Date(
        periodStart.getTime() + firstCycleDays * 24 * HOUR_MS,
      ),
      planEndsAt: new Date(periodStart.getTime() + 30 * 24 * HOUR_MS),
      schedulingTimezone: "UTC",
      sessionsTotal: totalSessions,
    },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "MENTORSHIP", mentorshipId: mentorship.id },
  });
  await prisma.appointmentParticipant.createMany({
    data: [
      {
        appointmentId: appointment.id,
        userId: host.userId,
        role: "EXPERT",
        status: "CONFIRMED",
      },
      {
        appointmentId: appointment.id,
        userId: subscriber.userId,
        role: "LEARNER",
        status: "CONFIRMED",
      },
    ],
  });
  await prisma.payment.create({
    data: {
      amountPaise: price,
      originalAmountPaise: price,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: subscriber.userId,
      appointmentId: appointment.id,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: price }] },
    },
  });
  return { mentorshipId: mentorship.id, appointmentId: appointment.id };
}

/**
 * A live paid plan (by default two weekly sessions) with one undated PENDING
 * tranche per cycle and no session placed; `session` places a SCHEDULED one.
 */
export async function seedApprovedPlan(
  periodStart: Date,
  shape: { sessionsPerWeek?: number; totalSessions?: number } = {},
) {
  const { sessionsPerWeek = 1, totalSessions = 2 } = shape;
  const host = await seedHost();
  const buyer = await seedLearner();
  const { mentorshipId, appointmentId } = await seedPaidMentorship(
    host,
    buyer,
    periodStart,
    { sessionsPerWeek, totalSessions },
  );
  await prisma.mentorship.update({
    where: { id: mentorshipId },
    data: { status: "APPROVED" },
  });
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true },
  });
  for (let cycle = 0; cycle < totalSessions / sessionsPerWeek; cycle++) {
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId: payment.id,
        grossAmountPaise: BigInt(200_000),
        platformFeePaise: BigInt(40_000),
        expertSharePaise: BigInt(160_000),
        cycleOrdinal: cycle,
        status: "PENDING",
        holdUntilAt: null,
      },
    });
  }
  const session = (ordinal: number, startsAt: Date) =>
    prisma.appointmentOccurrence.create({
      data: {
        appointmentId,
        ordinal,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: "SCHEDULED",
      },
      select: { id: true, startsAt: true, endsAt: true },
    });
  return {
    host,
    buyer,
    mentorshipId,
    appointmentId,
    paymentId: payment.id,
    session,
  };
}

/**
 * No two live, occupying rows of one host profile overlap — the invariant every
 * race test ends on (tentative holds included, unlike the exclusion constraint).
 */
export async function overlappingOccupyingPairs(
  expertProfileId: string,
): Promise<number> {
  const [{ pairs }] = await prisma.$queryRaw<{ pairs: number }[]>(Prisma.sql`
    SELECT count(*)::int AS pairs
    FROM "AppointmentOccurrence" a
    JOIN "AppointmentOccurrence" b
      ON a."expertProfileId" = b."expertProfileId"
     AND a.id < b.id
     AND tstzrange(a."startsAt", a."endsAt") && tstzrange(b."startsAt", b."endsAt")
    WHERE a."expertProfileId" = ${expertProfileId}
      AND a."deletedAt" IS NULL AND b."deletedAt" IS NULL
      AND a."hostCancelledAt" IS NULL AND b."hostCancelledAt" IS NULL
      AND a."completionStatus" <> 'CANCELLED' AND b."completionStatus" <> 'CANCELLED'`);
  return pairs;
}

/**
 * A one-shot gate: `pauseAfter` parks the first call of a function after its
 * real work, until the test opens the gate.
 */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  return {
    /** Resolves once the paused racer has done its work and parked. */
    arrived,
    open,
    async park() {
      reached();
      await opened;
    },
  };
}

/**
 * Resolves once `waiters` backends are waiting on a lock, so a racer is provably
 * parked behind the other's row lock; throws if they never wait.
 */
export async function untilLockWaiter(
  timeoutMs = 10_000,
  waiters = 1,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>(
      Prisma.sql`SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted`,
    );
    if (waiting >= waiters) return;
    if (Date.now() > deadline) {
      throw new Error("No backend waited on a lock: the race never blocked");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const OPEN_TX = { timeout: 25_000, maxWait: 10_000 };

/** Runs `first`, starts `second` on another connection once it has written, and commits `first` only when `second` waits on it. */
export async function firstCommitsWhileSecondWaits<A, B>(
  first: (tx: Tx) => Promise<A>,
  second: (tx: Tx) => Promise<B>,
) {
  let written!: () => void;
  const hasWritten = new Promise<void>((resolve) => (written = resolve));
  let commit!: () => void;
  const mayCommit = new Promise<void>((resolve) => (commit = resolve));
  const one = prisma.$transaction(async (tx) => {
    const answer = await first(tx);
    written();
    await mayCommit;
    return answer;
  }, OPEN_TX);
  await hasWritten;
  const two = prisma.$transaction(second, OPEN_TX);
  const settled = Promise.allSettled([one, two]);
  await untilLockWaiter();
  commit();
  return settled;
}
