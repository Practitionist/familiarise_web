/**
 * A live, paid plan with placed sessions for the database tier, and reads of
 * what an expert's dropped or missed session leaves: strikes, the plan's end,
 * and the notices staged for both sides.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost } from "./harness";
import { seedCardPayment } from "./harness-plans";

const DAY_MS = 24 * HOUR_MS;

/** A ₹6,000 plan, approved and paid, with one placed one-hour session per start, booked 30 days ago. */
export async function seedLivePlan(
  starts: readonly Date[],
  pricePaise = 600_000,
  organizationId: string | null = null,
) {
  const host = await seedHost();
  const learner = await seedConsultee();
  const first = Math.min(...starts.map((s) => s.getTime()));
  const last = Math.max(...starts.map((s) => s.getTime()));
  const bookedAt = new Date(Math.min(Date.now(), first) - 30 * DAY_MS);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Database tier plan",
      pricePaise: BigInt(pricePaise),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: starts.length,
    },
  });
  const planEndsAt = new Date(last + 7 * DAY_MS);
  const mentorship = await prisma.mentorship.create({
    data: {
      mentorshipPlanId: plan.id,
      requestedById: learner.learnerProfileId,
      status: "APPROVED",
      bookingSource: "DIRECT_CHECKOUT",
      schedulingPeriodStartsAt: bookedAt,
      schedulingPeriodEndsAt: new Date(bookedAt.getTime() + 7 * DAY_MS),
      planEndsAt,
      schedulingTimezone: "UTC",
      sessionsTotal: starts.length,
    },
  });
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "MENTORSHIP",
      mentorshipId: mentorship.id,
      organizationId,
    },
  });
  await prisma.appointmentParticipant.createMany({
    data: [
      { userId: host.userId, role: "EXPERT" as const },
      { userId: learner.userId, role: "LEARNER" as const },
    ].map((p) => ({
      ...p,
      appointmentId: appointment.id,
      status: "CONFIRMED" as const,
      createdAt: bookedAt,
    })),
  });
  const occurrenceIds: string[] = [];
  for (const [i, startsAt] of starts.entries()) {
    const row = await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: appointment.id,
        ordinal: i + 1,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
      },
    });
    occurrenceIds.push(row.id);
  }
  const payment = await seedCardPayment(
    learner.userId,
    appointment.id,
    pricePaise,
  );
  return {
    host,
    learner,
    mentorshipId: mentorship.id,
    appointmentId: appointment.id,
    occurrenceIds,
    planEndsAt,
    paymentId: payment.id,
  };
}
export type LivePlan = Awaited<ReturnType<typeof seedLivePlan>>;

/** Repays the ₹6,000 plan wholly in the learner's referral credit: a payment with no cash. */
export async function payInCredit(plan: {
  paymentId: string;
  learner: { userId: string };
}) {
  await prisma.$transaction(async (tx) => {
    await tx.paymentLeg.deleteMany({ where: { paymentId: plan.paymentId } });
    await tx.payment.update({
      where: { id: plan.paymentId },
      data: {
        amountPaise: BigInt(0),
        originalAmountPaise: BigInt(0),
        paymentIntent: `free_dbtier_${randomUUID()}`,
      },
    });
  });
  const credit = await prisma.referralCredit.create({
    data: {
      userId: plan.learner.userId,
      amountPaise: BigInt(600_000),
      usedAmountPaise: BigInt(600_000),
      remainingAmountPaise: BigInt(0),
      source: "REFEREE_BONUS",
      state: "VESTED",
      vestedAt: new Date(),
      usedAt: new Date(),
      expiresAt: new Date(Date.now() + 90 * DAY_MS),
      idempotencyKey: `dbtier-credit:${randomUUID()}`,
    },
  });
  await prisma.referralCreditUsage.create({
    data: {
      creditId: credit.id,
      paymentId: plan.paymentId,
      amountPaise: BigInt(600_000),
      originalAmountPaise: BigInt(600_000),
    },
  });
}

const strikeCause = (context: unknown) =>
  z.object({ strike: z.string() }).safeParse(context).data?.strike ?? null;

/** What the plan carries after an expert's drop or miss; `strikes` lists each strike's cause. */
export async function planAfter(plan: LivePlan) {
  const [mentorship, strikes, bells, emails] = await Promise.all([
    prisma.mentorship.findUniqueOrThrow({
      where: { id: plan.mentorshipId },
      select: { planEndsAt: true, sessionsDroppedByExpert: true },
    }),
    prisma.systemEvent.findMany({
      where: {
        correlationId: `expert-reliability:${plan.host.expertProfileId}`,
      },
      select: { context: true },
    }),
    prisma.notificationOutbox.findMany({
      where: {
        entityRef: `appointment:${plan.appointmentId}`,
        workflowId: "general-announcement",
      },
      select: { recipients: true },
    }),
    prisma.emailOutbox.findMany({
      where: { entityRef: `appointment:${plan.appointmentId}` },
      select: { emailType: true, deliveryUserId: true },
    }),
  ]);
  return {
    extendedDays:
      ((mentorship.planEndsAt?.getTime() ?? 0) - plan.planEndsAt.getTime()) /
      DAY_MS,
    dropped: mentorship.sessionsDroppedByExpert,
    strikes: strikes.map((row) => strikeCause(row.context)),
    bellRecipients: bells.flatMap((b) => b.recipients).sort(),
    emails: emails.map((e) => `${e.emailType}:${e.deliveryUserId}`).sort(),
  };
}

/** The bells and emails one notice of `emailType` sends to both sides, once each. */
export const toldBothOnce = (plan: LivePlan, emailType: string) => {
  const users = [plan.host.userId, plan.learner.userId].sort();
  return {
    bellRecipients: users,
    emails: users.map((u) => `${emailType}:${u}`).sort(),
  };
};
