/** Organisation-funded member seeds for the database tier: a licensed seat past its cap, a wallet-funded credit pool and an unpaid side payment. */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedLearner } from "./harness";
import { learnerSeat } from "../seed";

const DAY_MS = 24 * HOUR_MS;

/** An ACTIVE organisation funded by `funding`, with `userId` a LEARNER assigned to its `program` from yesterday for 30 days. */
async function seedFundedMember(
  userId: string,
  funding: Pick<
    Prisma.BillingAccountUncheckedCreateInput,
    "fundingSource" | "walletBalancePaise"
  > & { name: string; slug: string },
  program: Omit<Prisma.ProgramUncheckedCreateInput, "contractId">,
) {
  const { name, slug, ...accountFunding } = funding;
  const org = await prisma.organization.create({
    data: { name, slug: `${slug}-${randomUUID()}`, status: "ACTIVE" },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: `${randomUUID()}@db-tier.example.invalid`,
      ...accountFunding,
    },
  });
  await prisma.organization.update({
    where: { id: org.id },
    data: { billingAccountId: account.id },
  });
  const contract = await prisma.contract.create({
    data: {
      organizationId: org.id,
      billingAccountId: account.id,
      status: "ACTIVE",
      effectiveFrom: new Date(Date.now() - DAY_MS),
    },
  });
  const { id: programId } = await prisma.program.create({
    data: { ...program, contractId: contract.id },
  });
  const membership = await prisma.orgMembership.create({
    data: {
      userId,
      organizationId: org.id,
      role: "MEMBER",
      ...(await learnerSeat(userId)),
    },
  });
  const assignment = await prisma.programAssignment.create({
    data: {
      programId,
      orgMembershipId: membership.id,
      periodStart: new Date(Date.now() - DAY_MS),
      periodEnd: new Date(Date.now() + 30 * DAY_MS),
    },
  });
  return {
    orgId: org.id,
    billingAccountId: account.id,
    assignmentId: assignment.id,
  };
}

/** An ACTIVE licence-funded organisation whose member's seat covers `cap` sessions and charges the member past it. */
export async function seedLicensedMember(userId: string, cap: number) {
  const { orgId, assignmentId } = await seedFundedMember(
    userId,
    { name: "Licensed org", slug: "licensed", fundingSource: "LICENSE" },
    {
      type: "LICENSED_SEAT",
      name: "Seat",
      coveredPlanTypes: ["CONSULTATION"],
      licensedSeatConfig: {
        create: {
          ratePerSeatPaise: BigInt(0),
          cycle: "MONTHLY",
          coveredEngagementsPerCycle: cap,
          overageBehavior: "CHARGE_MEMBER",
        },
      },
    },
  );
  return { orgId, assignmentId };
}

/** An ACTIVE wallet-funded organisation holding `balancePaise`, whose member's credit pool covers consultations. */
export async function seedWalletMember(userId: string, balancePaise: number) {
  const { orgId, billingAccountId } = await seedFundedMember(
    userId,
    {
      name: "Wallet org",
      slug: "wallet",
      fundingSource: "WALLET",
      walletBalancePaise: BigInt(balancePaise),
    },
    {
      type: "CREDIT_POOL",
      name: "Pool",
      coveredPlanTypes: ["CONSULTATION"],
      creditPoolConfig: {
        create: { cycle: "MONTHLY", creditBudgetPaise: 10_000_000 },
      },
    },
  );
  return { orgId, billingAccountId };
}

/** An ACTIVE organisation billed by monthly invoice, whose member's credit pool covers consultations. */
export async function seedInvoicedMember(userId: string) {
  const { orgId, billingAccountId } = await seedFundedMember(
    userId,
    { name: "Invoiced org", slug: "invoiced", fundingSource: "INVOICE" },
    {
      type: "CREDIT_POOL",
      name: "Pool",
      coveredPlanTypes: ["CONSULTATION"],
      creditPoolConfig: {
        create: { cycle: "MONTHLY", creditBudgetPaise: 10_000_000 },
      },
    },
  );
  return { orgId, billingAccountId };
}

export const SEAT = 300_000;
export const CARVED = 240_000;
export const BASE = 60_000;

/** A ₹3,000 seat carved to ₹2,400 whose member owes ₹600, before that charge fails. */
export async function seedCarvedSeat(rail: "WALLET" | "INVOICE_ACCRUAL") {
  const { userId } = await seedLearner();
  const { orgId, billingAccountId } =
    rail === "WALLET"
      ? await seedWalletMember(userId, 1_000_000)
      : await seedInvoicedMember(userId);
  const { id: programAssignmentId } =
    await prisma.programAssignment.findFirstOrThrow({
      where: { program: { contract: { organizationId: orgId } } },
      select: { id: true },
    });
  const parent = await prisma.payment.create({
    data: {
      amountPaise: CARVED,
      originalAmountPaise: SEAT,
      paymentMethod: "NONE",
      paymentIntent: `org_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      gstRegime: "REGISTERED",
      userId,
      organizationId: orgId,
      billingAccountId,
      legs: {
        create: {
          source: rail,
          amountPaise: CARVED,
        },
      },
    },
    select: { id: true },
  });
  const side = await prisma.payment.create({
    data: {
      amountPaise: BASE,
      originalAmountPaise: BASE,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId,
      organizationId: orgId,
      parentPaymentId: parent.id,
      legs: { create: { source: "CARD", amountPaise: BASE } },
    },
    select: { id: true, paymentIntent: true },
  });
  const event = await prisma.overageEvent.create({
    data: {
      programAssignment: { connect: { id: programAssignmentId } },
      bookingUtilization: {
        create: {
          programAssignmentId,
          paymentId: parent.id,
          priceAtBookingPaise: SEAT,
          wasOverage: true,
        },
      },
      overageBehavior: "CHARGE_MEMBER",
      basePaise: BASE,
      marginalPaise: BASE,
      payment: { connect: { id: side.id } },
    },
    select: { id: true },
  });
  return {
    userId,
    orgId,
    billingAccountId,
    parentId: parent.id,
    sideId: side.id,
    sideOrder: side.paymentIntent,
    eventId: event.id,
  };
}
/** A card-paid parent's unpaid ₹236 member overage (₹200 surcharge and its GST), as allocation records one. */
export async function seedUnpaidMemberOverage(
  parent: { id: string; amountPaise: number },
  userId: string,
) {
  const { assignmentId } = await seedLicensedMember(userId, 0);
  const utilization = await prisma.bookingUtilization.create({
    data: {
      programAssignmentId: assignmentId,
      paymentId: parent.id,
      priceAtBookingPaise: parent.amountPaise,
      wasOverage: true,
    },
  });
  const side = await prisma.payment.create({
    data: {
      amountPaise: BigInt(23_600),
      originalAmountPaise: BigInt(20_000),
      taxAmountPaise: BigInt(3_600),
      paymentMethod: "CARD",
      paymentIntent: `overage:${parent.id}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId,
      parentPaymentId: parent.id,
      legs: { create: { source: "CARD", amountPaise: BigInt(23_600) } },
    },
  });
  await prisma.overageEvent.create({
    data: {
      programAssignmentId: assignmentId,
      bookingUtilizationId: utilization.id,
      overageBehavior: "CHARGE_MEMBER",
      surchargePaise: BigInt(20_000),
      marginalPaise: BigInt(23_600),
      chargeStatus: "PENDING",
      paymentId: side.id,
    },
  });
  return side;
}

/** The payment's expert earnings with their active holds. */
export const earningsOf = (paymentId: string) =>
  prisma.expertEarnings.findMany({
    where: { paymentId },
    orderBy: { cycleOrdinal: "asc" },
    include: {
      holds: {
        where: { releasedAt: null },
        select: { reason: true, sourceRef: true },
      },
    },
  });

export const overageHeld = (parentId: string) => ({
  status: "HELD",
  preHoldStatus: "PENDING",
  holds: [{ reason: "OVERAGE", sourceRef: parentId }],
});
export const released = { status: "PENDING", preHoldStatus: null, holds: [] };
