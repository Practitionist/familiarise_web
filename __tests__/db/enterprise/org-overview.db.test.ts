/**
 * What the Overview counts, read from a real database: a member sees only what
 * they owe for this organisation's programs and their soonest sessions, and the
 * owner sees invitations no email went out for and the fullest program.
 */
import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";

const delivery = vi.hoisted(() => ({
  read: null as null | ((ids: string[]) => Map<string, string>),
}));
vi.mock("../../../lib/enterprise/invitation-email", async (original) => {
  const real =
    await original<typeof import("../../../lib/enterprise/invitation-email")>();
  return {
    ...real,
    readInvitationEmailDelivery: async (
      ...args: Parameters<typeof real.readInvitationEmailDelivery>
    ) =>
      delivery.read
        ? delivery.read([...args[1]])
        : real.readInvitationEmailDelivery(...args),
  };
});

import { getOrgMemberUpcoming } from "../../../lib/data/org-appointments";
import { getOrgMemberOverview } from "../../../lib/data/org-overview";
import { resolveActivationSignals } from "../../../lib/enterprise/org-activation-signals";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import {
  addMember,
  daysFromNow,
  seedSeat,
  seedSeatProgram,
  seedSponsorOrg,
} from "./harness-sponsor";

afterAll(() => prisma.$disconnect());

/** A member's confirmed 1:1 in the organisation, with a session at each instant. */
async function seedBooking(
  orgId: string,
  plan: { id: string; expertProfileId: string },
  learnerProfileId: string,
  starts: Date[],
) {
  const consultation = await prisma.consultation.create({
    data: {
      consultationPlanId: plan.id,
      requestedById: learnerProfileId,
      status: "APPROVED",
      bookingSource: "REQUEST_SUBMITTED",
    },
  });
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "CONSULTATION",
      consultationId: consultation.id,
      organizationId: orgId,
      occurrences: {
        create: starts.map((startsAt, i) => ({
          ordinal: i + 1,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS / 2),
          isTentative: false,
          expertProfileId: plan.expertProfileId,
        })),
      },
    },
    select: { id: true },
  });
  return appointment.id;
}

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
  const firstToEnd = daysFromNow(10);
  for (const [engagementsUsed, periodEnd] of [
    [4, daysFromNow(25)],
    [3, firstToEnd],
  ] as const) {
    const member = await addMember(org.orgId, "MEMBER");
    await seedSeat(programId, member.membershipId, {
      engagementsUsed,
      periodEnd,
    });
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
    cappedProgram: {
      unit: "SESSIONS",
      used: 7,
      total: 8,
      periodEnd: firstToEnd.toISOString(),
    },
  });
});

it("counts a capped send as unsent, and a failed delivery read as unknown", async () => {
  const org = await seedSponsorOrg();
  const ids = await Promise.all(
    ["capped", "sent", "sending"].map(async (name) => {
      const row = await prisma.invitation.create({
        data: {
          organizationId: org.orgId,
          email: `${name}-${randomUUID()}@db-tier.example.invalid`,
          role: "MEMBER",
          persona: "LEARNER",
          token: randomUUID(),
          inviterId: org.owner.userId,
          expiresAt: daysFromNow(7),
        },
      });
      return row.id;
    }),
  );

  delivery.read = () =>
    new Map([
      [ids[0], "daily_limit"],
      [ids[1], "sent"],
      [ids[2], "sending"],
    ]);
  expect(await resolveActivationSignals(org.orgId)).toMatchObject({
    pendingInvitationCount: 3,
    unsentInvitationCount: 1,
  });

  delivery.read = () => {
    throw new Error("outbox down");
  };
  expect(await resolveActivationSignals(org.orgId)).toMatchObject({
    pendingInvitationCount: 3,
    unsentInvitationCount: null,
  });
  delivery.read = null;
});

it("reads a member's soonest sessions, one still open to rejoin included", async () => {
  const org = await seedSponsorOrg();
  const member = await addMember(org.orgId, "MEMBER");
  const { learnerProfileId } = await prisma.learnerProfile
    .findUniqueOrThrow({
      where: { userId: member.userId },
      select: { id: true },
    })
    .then((p) => ({ learnerProfileId: p.id }));
  const host = await seedHost();
  const plan = await prisma.consultationPlan.create({
    data: {
      title: "Overview sessions",
      pricePaise: BigInt(100_000),
      expertProfileId: host.expertProfileId,
      durationInHours: 1,
    },
    select: { id: true },
  });
  const book = (starts: Date[]) =>
    seedBooking(
      org.orgId,
      { id: plan.id, expertProfileId: host.expertProfileId },
      learnerProfileId,
      starts,
    );
  const justEnded = new Date(Date.now() - 40 * 60_000);
  // Booked first, so a list ordered by booking date would drop it.
  const soonest = await book([justEnded, futureAt(20, 9)]);
  for (let i = 0; i < 100; i++) {
    await book([futureAt(30 + i, 10)]);
  }

  const { items } = await getOrgMemberUpcoming(org.orgId, member.userId);

  expect(items).toHaveLength(100);
  const first = items.find((a) => a.id === soonest);
  expect(first).toMatchObject({
    occurrences: [{ startsAt: justEnded }, { startsAt: expect.any(Date) }],
  });
});
