/**
 * A sponsoring organisation with a licensed-seat program, and the signed-in user
 * its routes read, for the database tier. No route is imported here.
 */
import { randomUUID } from "node:crypto";
import type { OrgRole, PlatformRole } from "@prisma/client";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { signedIn } from "../harness-signed-in";
import { learnerSeat, seedUser } from "../seed";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const daysFromNow = (days: number) =>
  new Date(Date.now() + days * DAY_MS);

export function signIn(
  userId: string,
  { role = "USER", createdAt }: { role?: PlatformRole; createdAt?: Date } = {},
) {
  signedIn.current = { id: userId, role, signedInAt: createdAt };
}

export const jsonRequest = (method: string, body?: unknown) =>
  new NextRequest("http://localhost/x", {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

/** A user holding `role` in the organisation; MEMBER rows are learners. */
export async function addMember(orgId: string, role: OrgRole) {
  const user = await seedUser();
  const membership = await prisma.orgMembership.create({
    data: {
      userId: user.userId,
      organizationId: orgId,
      role,
      ...(role === "MEMBER" && (await learnerSeat(user.userId))),
    },
    select: { id: true },
  });
  return { userId: user.userId, membershipId: membership.id };
}

/** An ACTIVE sponsor with its Owner signed in and a billing account on `INVOICE` funding. */
export async function seedSponsorOrg() {
  const id = randomUUID();
  const org = await prisma.organization.create({
    data: {
      name: "Database tier sponsor",
      slug: `db-tier-sponsor-${id}`,
      status: "ACTIVE",
      canSponsor: true,
    },
    select: { id: true, slug: true },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: `${id}@db-tier.example.invalid`,
      fundingSource: "INVOICE",
    },
    select: { id: true },
  });
  await prisma.organization.update({
    where: { id: org.id },
    data: { billingAccountId: account.id },
  });
  const owner = await addMember(org.id, "OWNER");
  signIn(owner.userId);
  return {
    orgId: org.id,
    slug: org.slug,
    billingAccountId: account.id,
    owner,
  };
}
export type SponsorOrg = Awaited<ReturnType<typeof seedSponsorOrg>>;

/** An active contract, its per-seat subscription billing `seats`, and a licensed-seat program. */
export async function seedSeatProgram(org: SponsorOrg, { seats = 0 } = {}) {
  const contract = await prisma.contract.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      status: "ACTIVE",
      effectiveFrom: daysFromNow(-30),
    },
    select: { id: true },
  });
  const subscription = await prisma.billingSubscription.create({
    data: {
      contractId: contract.id,
      billingAccountId: org.billingAccountId,
      model: "PER_SEAT",
      cycle: "MONTHLY",
      ratePerSeatPaise: BigInt(50_000),
      activeSeatCount: seats,
      currentCycleStart: daysFromNow(-5),
      currentCycleEnd: daysFromNow(25),
      nextInvoiceAt: daysFromNow(25),
      startsAt: daysFromNow(-30),
    },
    select: { id: true },
  });
  const program = await prisma.program.create({
    data: {
      contractId: contract.id,
      type: "LICENSED_SEAT",
      name: "Database tier seats",
      coveredPlanTypes: ["CONSULTATION"],
      licensedSeatConfig: {
        create: {
          cycle: "MONTHLY",
          ratePerSeatPaise: BigInt(50_000),
          coveredEngagementsPerCycle: 4,
          activeSeatCount: seats,
        },
      },
    },
    select: { id: true },
  });
  return {
    contractId: contract.id,
    subscriptionId: subscription.id,
    programId: program.id,
  };
}

export async function seedSeat(
  programId: string,
  orgMembershipId: string,
  {
    periodStart = daysFromNow(-5),
    periodEnd = daysFromNow(25),
    engagementsUsed = 0,
    consumedPaise = 0,
    /** When it was given; the test's own clock unless told. */
    createdAt = undefined as Date | undefined,
  } = {},
) {
  const row = await prisma.programAssignment.create({
    data: {
      programId,
      orgMembershipId,
      periodStart,
      periodEnd,
      engagementsUsed,
      consumedPaise: BigInt(consumedPaise),
      createdAt,
    },
    select: { id: true },
  });
  return row.id;
}

/** The seats the next invoice bills. */
export const billedSeats = async (subscriptionId: string) =>
  (
    await prisma.billingSubscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      select: { activeSeatCount: true },
    })
  ).activeSeatCount;

export const auditActions = async (orgId: string) =>
  (
    await prisma.orgAuditLog.findMany({
      where: { organizationId: orgId },
      select: { action: true },
      orderBy: { action: "asc" },
    })
  ).map((row) => row.action);
