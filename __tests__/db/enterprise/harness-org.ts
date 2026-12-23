/** An organisation with an owner and one expert, and bookings on its own plans, for the database tier. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  futureAt,
  seedConsultee,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "../booking/harness";
import { seedUser } from "../seed";

/** An active host organisation, its Owner, and `host` as its active expert. */
export async function seedOrgWithExpert(given?: SeededHost) {
  const host = given ?? (await seedHost());
  const owner = await seedUser();
  const org = await prisma.organization.create({
    data: {
      name: "Database tier host org",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
      canHost: true,
    },
    select: { id: true },
  });
  const ownerMembership = await prisma.orgMembership.create({
    data: { userId: owner.userId, organizationId: org.id, role: "OWNER" },
    select: { id: true },
  });
  const membership = await prisma.orgMembership.create({
    data: {
      userId: host.userId,
      organizationId: org.id,
      role: "MEMBER",
      persona: "EXPERT",
      expertProfileId: host.expertProfileId,
    },
    select: { id: true },
  });
  return {
    orgId: org.id,
    ownerUserId: owner.userId,
    ownerMembershipId: ownerMembership.id,
    memberId: membership.id,
    host,
  };
}
export type SeededOrg = Awaited<ReturnType<typeof seedOrgWithExpert>>;

/** A confirmed 1:1 its learner paid for themselves; `orgId` puts its plan in that organisation. */
export async function seedBookedOneToOne(
  host: SeededHost,
  orgId: string | null,
  {
    kind = "consultation",
    startsAt = futureAt(5, 9),
  }: { kind?: "consultation" | "subscription"; startsAt?: Date } = {},
) {
  const learner = await seedConsultee();
  const booking = await seedOneToOne(
    kind,
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  const data = {
    where: { id: booking.planId },
    data: { organizationId: orgId },
  };
  if (kind === "consultation") await prisma.consultationPlan.update(data);
  else await prisma.mentorshipPlan.update(data);
  return { ...booking, learner };
}

/** A trial booked on a mentorship plan of the organisation: free, or paid by its learner's card. */
export async function seedBookedTrial(
  host: SeededHost,
  orgId: string,
  startsAt = futureAt(6, 9),
  { paidPaise = 0 }: { paidPaise?: number } = {},
) {
  const learner = await seedConsultee();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Organisation mentorship",
      pricePaise: BigInt(400_000),
      trialEnabled: true,
      trialPricePaise: BigInt(paidPaise),
      expertProfileId: host.expertProfileId,
      organizationId: orgId,
    },
  });
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "TRIAL",
      occurrences: {
        create: {
          ordinal: 1,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS / 2),
          expertProfileId: host.expertProfileId,
        },
      },
      participants: {
        create: [
          { userId: host.userId, role: "EXPERT", status: "CONFIRMED" },
          { userId: learner.userId, role: "LEARNER", status: "CONFIRMED" },
        ],
      },
    },
    select: { id: true, occurrences: { select: { id: true } } },
  });
  const payment =
    paidPaise > 0
      ? await prisma.payment.create({
          data: {
            amountPaise: BigInt(paidPaise),
            originalAmountPaise: BigInt(paidPaise),
            paymentMethod: "CARD",
            paymentIntent: `order_dbtier_${randomUUID()}`,
            paymentGateway: "RAZORPAY",
            paymentStatus: "SUCCEEDED",
            userId: learner.userId,
            appointmentId: appointment.id,
            isMockPayment: true,
            legs: {
              create: [{ source: "CARD", amountPaise: BigInt(paidPaise) }],
            },
          },
          select: { id: true },
        })
      : null;
  const trial = await prisma.trial.create({
    data: {
      status: "SCHEDULED",
      learnerProfileId: learner.learnerProfileId,
      expertProfileId: host.expertProfileId,
      mentorshipPlanId: plan.id,
      appointmentId: appointment.id,
      paymentId: payment?.id,
    },
    select: { id: true },
  });
  return {
    trialId: trial.id,
    paymentId: payment?.id ?? null,
    appointmentId: appointment.id,
    occurrenceId: appointment.occurrences[0].id,
    learner,
  };
}

const DAY_MS = 24 * HOUR_MS;

/** A published class of four sessions on the organisation's plan, the first `held` over, its period ending in `periodDays`. */
export async function seedClassOfFour(
  org: SeededOrg,
  { held, periodDays }: { held: number; periodDays: number },
) {
  const plan = await prisma.classPlan.create({
    data: {
      title: "Organisation class",
      pricePaise: BigInt(40_000),
      totalSessions: 4,
      expertProfileId: org.host.expertProfileId,
      organizationId: org.orgId,
    },
  });
  return prisma.appointment.create({
    data: {
      appointmentType: "CLASS",
      class: {
        create: {
          status: "SCHEDULED",
          classPlanId: plan.id,
          schedulingPeriodStartsAt: new Date(Date.now() - 40 * DAY_MS),
          schedulingPeriodEndsAt: new Date(Date.now() + periodDays * DAY_MS),
        },
      },
      occurrences: {
        create: Array.from({ length: held }, (_, i) => {
          const startsAt = new Date(Date.now() - (30 - i) * DAY_MS);
          return {
            ordinal: i + 1,
            startsAt,
            endsAt: new Date(startsAt.getTime() + HOUR_MS),
            completionStatus: "COMPLETED" as const,
            expertProfileId: org.host.expertProfileId,
          };
        }),
      },
    },
    select: { id: true },
  });
}

export const membershipOf = (memberId: string) =>
  prisma.orgMembership.findUniqueOrThrow({ where: { id: memberId } });
