/** A ₹6,000 plan of 4 for the outage suites: two sessions held, two never placed, its payment as a card or an organisation's wallet makes it. */
import { afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS } from "./harness";
import { seedLivePlan, type LivePlan } from "./harness-plan-sessions";

const DAY_MS = 24 * HOUR_MS;
/** One session's share of the price. */
export const SHARE = 150_000;

/** The plan's payment as its learner's organisation's wallet makes it. */
export async function payFromWallet(
  plan: Pick<LivePlan, "paymentId">,
  pricePaise = 600_000,
) {
  const org = await prisma.organization.create({
    data: { name: "Acme", slug: `db-tier-${randomUUID()}`, status: "ACTIVE" },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: "billing@acme.test",
      fundingSource: "WALLET",
      walletBalancePaise: BigInt(0),
    },
  });
  await prisma.payment.update({
    where: { id: plan.paymentId },
    data: {
      paymentMethod: "NONE",
      paymentIntent: `org_wallet_dbtier_${randomUUID()}`,
      organizationId: org.id,
      billingAccountId: account.id,
      legs: {
        deleteMany: {},
        create: [{ source: "WALLET", amountPaise: BigInt(pricePaise) }],
      },
    },
  });
  return account.id;
}

const seeded: string[] = [];

/** The tier shares one database, so no plan a suite seeds here is left for another suite's settlement run. */
afterAll(async () => {
  await prisma.mentorship.updateMany({
    where: { id: { in: seeded } },
    data: { status: "COMPLETED" },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointment: { mentorshipId: { in: seeded } } },
    data: { seatsSettledAt: new Date() },
  });
});

/** Every suite that places a session on a day it names stays nearer than this; the plans here sit past it, so neither's incident reaches the other. */
const PAST_EVERY_NAMED_DAY = 400;

/** A random hour more than a year back that no other plan seeded here overlaps, so an incident declared on it reaches one plan, and none is declared on it or on the plan's next session, a week later. */
async function freeHour(): Promise<Date> {
  for (;;) {
    const hit = new Date(
      Date.now() -
        Math.floor((PAST_EVERY_NAMED_DAY + Math.random() * 300) * 24) *
          HOUR_MS -
        Math.floor(Math.random() * 3_000_000),
    );
    const taken = await prisma.appointmentOccurrence.count({
      where: {
        startsAt: { lt: new Date(hit.getTime() + 2 * HOUR_MS) },
        endsAt: { gt: new Date(hit.getTime() - HOUR_MS) },
      },
    });
    const struck = await prisma.platformIncident.count({
      where: {
        OR: [0, 7 * DAY_MS].map((later) => ({
          startsAt: { lt: new Date(hit.getTime() + later + 2 * HOUR_MS) },
          endsAt: { gt: new Date(hit.getTime() + later - HOUR_MS) },
        })),
      },
    });
    if (taken + struck === 0) return hit;
  }
}

/** The plan with both placed sessions held and two never placed; the first session is the incident's. */
export async function seedHalfHeldPlan(planEndsAt: Date, pricePaise = 600_000) {
  const hit = await freeHour();
  const plan = await seedLivePlan(
    [hit, new Date(hit.getTime() + 7 * DAY_MS)],
    pricePaise,
  );
  seeded.push(plan.mentorshipId);
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { sessionsTotal: 4, planEndsAt },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: plan.appointmentId },
    data: { completionStatus: "COMPLETED", completedAt: hit },
  });
  await prisma.payment.update({
    where: { id: plan.paymentId },
    data: { createdAt: new Date(hit.getTime() - 30 * DAY_MS) },
  });
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: plan.appointmentId, role: "LEARNER" },
    data: { paymentId: plan.paymentId },
  });
  return { ...plan, hit, occurrenceId: plan.occurrenceIds[0] };
}
export type SeededPlan = Awaited<ReturnType<typeof seedHalfHeldPlan>>;
