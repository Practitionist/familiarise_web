/**
 * What the Overview counts, read from a real database: a member sees only what
 * they owe for this organisation's programs, and the owner sees invitations no
 * email went out for and the program that has used most of its places.
 */
import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";

import { getOrgMemberOverview } from "../../../lib/data/org-overview";
import { resolveActivationSignals } from "../../../lib/enterprise/org-activation-signals";
import prisma from "../../../lib/prisma";
import {
  addMember,
  daysFromNow,
  seedSeat,
  seedSeatProgram,
  seedSponsorOrg,
} from "./harness-sponsor";

afterAll(() => prisma.$disconnect());

/** An extra session the member still has to pay for on this place. */
async function seedOwedExtra(
  orgId: string,
  userId: string,
  programAssignmentId: string,
  marginalPaise: number,
) {
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(marginalPaise),
      originalAmountPaise: BigInt(marginalPaise),
      paymentMethod: "CARD",
      paymentIntent: `overview_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId,
      organizationId: orgId,
      // The member's own card: legs must sum to the payment's amount.
      legs: { create: { source: "CARD", amountPaise: BigInt(marginalPaise) } },
    },
    select: { id: true },
  });
  const utilization = await prisma.bookingUtilization.create({
    data: {
      programAssignmentId,
      paymentId: payment.id,
      priceAtBookingPaise: marginalPaise,
      wasOverage: true,
    },
    select: { id: true },
  });
  await prisma.overageEvent.create({
    data: {
      programAssignmentId,
      bookingUtilizationId: utilization.id,
      overageBehavior: "CHARGE_MEMBER",
      basePaise: marginalPaise,
      marginalPaise,
      paymentId: payment.id,
    },
  });
}

it("shows a member only what they owe in this organisation", async () => {
  const org = await seedSponsorOrg();
  const { programId } = await seedSeatProgram(org);
  const member = await addMember(org.orgId, "MEMBER");
  const place = await seedSeat(programId, member.membershipId, {
    engagementsUsed: 4,
  });
  await seedOwedExtra(org.orgId, member.userId, place, 175_000);

  const read = (orgId: string) =>
    getOrgMemberOverview({
      orgId,
      userId: member.userId,
      orgMembershipId: member.membershipId,
      expertProfileId: null,
      rateCardOverrideId: null,
      isLearner: true,
      isExpert: false,
    });

  const here = await read(org.orgId);
  expect(here.owed).toEqual({
    count: 1,
    paise: 175_000,
    programs: ["Database tier seats"],
  });
  expect(here.allowances).toMatchObject([
    { unit: "SESSIONS", used: 4, total: 4 },
  ]);

  const elsewhere = await read((await seedSponsorOrg()).orgId);
  expect(elsewhere.owed).toMatchObject({ count: 0, paise: 0 });
  expect(elsewhere.allowances).toEqual([]);
});

it("counts unsent invitations and finds the fullest program", async () => {
  const org = await seedSponsorOrg();
  const { programId } = await seedSeatProgram(org);
  for (const engagementsUsed of [4, 3]) {
    const member = await addMember(org.orgId, "MEMBER");
    await seedSeat(programId, member.membershipId, { engagementsUsed });
  }
  const invite = (expiresAt: Date) =>
    prisma.invitation.create({
      data: {
        organizationId: org.orgId,
        email: `${randomUUID()}@db-tier.example.invalid`,
        role: "MEMBER",
        persona: "LEARNER",
        token: randomUUID(),
        inviterId: org.owner.userId,
        expiresAt,
      },
    });
  await invite(daysFromNow(7));
  await invite(daysFromNow(-1));

  const signals = await resolveActivationSignals(org.orgId);
  expect(signals).toMatchObject({
    unsentInvitationCount: 1,
    unscheduledPaidCount: 0,
    unscheduledOldestAt: null,
    buyerAddressComplete: false,
    cappedProgram: { unit: "SESSIONS", used: 7, total: 8 },
  });
});
