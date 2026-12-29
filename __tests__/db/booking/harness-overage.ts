/** Organisation-funded member seeds for the database tier: a licensed seat past its cap, a wallet-funded credit pool and an unpaid side payment. */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { recordOverageAtCheckout } from "../../../lib/payments/billing/overage-settlement";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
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

type SeatRail = "WALLET" | "INVOICE_ACCRUAL";
type FundedRail = SeatRail | "LICENSE" | "CARD";
/** The account a rail's booking journal debits; a licence absorbs the price. */
const RAIL_ACCOUNT = {
  WALLET: "WALLET",
  INVOICE_ACCRUAL: "ORG_RECEIVABLE",
  LICENSE: "DISCOUNT",
  CARD: "GATEWAY_CLEARING",
} as const;

/** An organisation-funded booking of `amountPaise` left on `rail`, one engagement of its member's credit pool. */
async function seedOrgBooking(rail: FundedRail, amountPaise: number) {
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
      amountPaise,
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
          amountPaise: rail === "LICENSE" ? 0 : amountPaise,
        },
      },
      bookingUtilization: {
        create: {
          programAssignmentId,
          priceAtBookingPaise: SEAT,
          wasOverage: true,
        },
      },
    },
    select: { id: true, bookingUtilization: { select: { id: true } } },
  });
  return {
    userId,
    orgId,
    billingAccountId,
    programAssignmentId,
    parentId: parent.id,
    utilizationId: parent.bookingUtilization!.id,
  };
}

/** A ₹3,000 seat carved to ₹2,400 whose member owes ₹600, before that charge fails. */
export async function seedCarvedSeat(rail: SeatRail) {
  const { utilizationId, ...seat } = await seedOrgBooking(rail, CARVED);
  const side = await prisma.payment.create({
    data: {
      amountPaise: BASE,
      originalAmountPaise: BASE,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId: seat.userId,
      organizationId: seat.orgId,
      parentPaymentId: seat.parentId,
      legs: { create: { source: "CARD", amountPaise: BASE } },
    },
    select: { id: true, paymentIntent: true },
  });
  const event = await prisma.overageEvent.create({
    data: {
      programAssignmentId: seat.programAssignmentId,
      bookingUtilizationId: utilizationId,
      overageBehavior: "CHARGE_MEMBER",
      basePaise: BASE,
      marginalPaise: BASE,
      paymentId: side.id,
    },
    select: { id: true },
  });
  return {
    ...seat,
    sideId: side.id,
    sideOrder: side.paymentIntent,
    eventId: event.id,
  };
}
export type CarvedSeat = Awaited<ReturnType<typeof seedCarvedSeat>>;

/** The top-up behind the seeded wallet, whose balance is what `spentPaise` left of it. */
async function journalOpeningBalance(
  seat: Pick<CarvedSeat, "orgId" | "billingAccountId">,
  spentPaise: number,
) {
  const { walletBalancePaise } = await prisma.billingAccount.findUniqueOrThrow({
    where: { id: seat.billingAccountId },
    select: { walletBalancePaise: true },
  });
  const amountPaise = Number(walletBalancePaise) + spentPaise;
  await prisma.$transaction((tx) =>
    postLedgerTxn(tx, {
      idempotencyKey: `seed-topup:${seat.billingAccountId}`,
      kind: "TOPUP",
      postings: [
        { account: { kind: "CASH" }, direction: "DEBIT", amountPaise },
        {
          account: { kind: "WALLET", organizationId: seat.orgId },
          direction: "CREDIT",
          amountPaise,
        },
      ],
    }),
  );
}

/** The `sessions` a ₹3,000 seat metered, and the journal its checkout posts for what the organisation owes of it. */
async function journalSeat(
  seat: Omit<CarvedSeat, "sideId" | "sideOrder" | "eventId">,
  rail: FundedRail,
  orgPaise: number,
  sessions = 4,
) {
  const { orgMembershipId } = await prisma.programAssignment.update({
    where: { id: seat.programAssignmentId },
    data: {
      engagementsUsed: sessions,
      consumedPaise: SEAT,
      overageCount: 1,
    },
    select: { orgMembershipId: true },
  });
  await prisma.usageLedgerEntry.create({
    data: {
      programAssignmentId: seat.programAssignmentId,
      orgMembershipId,
      paymentId: seat.parentId,
      engagementsConsumed: sessions,
      priceAtBookingPaise: SEAT,
      wasOverage: true,
    },
  });
  if (rail === "WALLET") await journalOpeningBalance(seat, orgPaise);
  await prisma.$transaction((tx) =>
    postLedgerTxn(tx, {
      idempotencyKey: `booking:${seat.parentId}`,
      kind: "BOOKING",
      paymentId: seat.parentId,
      postings: [
        {
          account: {
            kind: RAIL_ACCOUNT[rail],
            ...((rail === "WALLET" || rail === "INVOICE_ACCRUAL") && {
              organizationId: seat.orgId,
            }),
          },
          direction: "DEBIT",
          amountPaise: orgPaise,
        },
        ...(orgPaise < SEAT
          ? [
              {
                account: { kind: "DISCOUNT" as const },
                direction: "DEBIT" as const,
                amountPaise: SEAT - orgPaise,
              },
            ]
          : []),
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise: SEAT,
        },
      ],
    }),
  );
}

/** {@link seedCarvedSeat} with its sessions metered and journalled, as one checkout does. */
export async function seedJournalledSeat(rail: SeatRail, sessions = 4) {
  const seat = await seedCarvedSeat(rail);
  await journalSeat(seat, rail, CARVED, sessions);
  return seat;
}

/** One more session of `pricePaise` is scheduled on a seat whose credit pool is spent, charged as `config` says. */
async function scheduleOverCap(
  seat: Pick<
    CarvedSeat,
    "orgId" | "programAssignmentId" | "parentId" | "userId"
  >,
  pricePaise: number,
  config: Prisma.CreditPoolConfigUpdateManyMutationInput,
  priceExcludesGst = true,
) {
  await prisma.creditPoolConfig.updateMany({
    where: { program: { contract: { organizationId: seat.orgId } } },
    data: { ...config, creditBudgetPaise: SEAT },
  });
  await prisma.$transaction((tx) =>
    recordOverageAtCheckout({
      tx,
      programAssignmentId: seat.programAssignmentId,
      utilization: {
        programType: "CREDIT_POOL",
        engagementsConsumedDelta: 1,
        engagementsUsedAfter: 5,
        consumedPaiseAfter: SEAT + pricePaise,
        creditBudgetPaise: SEAT,
        usageLedgerEntryId: randomUUID(),
      },
      bookingPricePaise: pricePaise,
      priceExcludesGst,
      paymentId: seat.parentId,
      userId: seat.userId,
      organizationId: seat.orgId,
      paymentGateway: "RAZORPAY",
      isLazyAllocation: true,
    }),
  );
}

/** ₹10,000.00 and the 18% GST the organisation pays on it. */
export const EXTRA = 1_000_000;
export const EXTRA_GST = 180_000;
export const EXTRA_CHARGE = EXTRA + EXTRA_GST;

/**
 * A ₹3,000 seat of `sessions` paid by `rail`, then a session past the limit whose ₹11,800.00 the organisation pays on
 * an invoice line of its own; `beforeCharge` runs between them, as an invoice-funded seat is billed before it.
 */
export async function seedOrgChargedSeat(
  rail: "INVOICE_ACCRUAL" | "LICENSE" | "CARD",
  {
    sessions = 4,
    beforeCharge,
  }: {
    sessions?: number;
    beforeCharge?: (seat: {
      orgId: string;
      parentId: string;
    }) => Promise<unknown>;
  } = {},
) {
  const { utilizationId, ...seat } = await seedOrgBooking(rail, SEAT);
  await journalSeat(seat, rail, SEAT, sessions);
  await beforeCharge?.(seat);
  // A licence's price holds its GST; on the other rails the organisation pays a surcharge as large as the price.
  if (rail === "LICENSE") {
    const licensed = { overageBehavior: "CHARGE_ORG" } as const;
    await scheduleOverCap(seat, EXTRA_CHARGE, licensed, false);
  } else {
    await scheduleOverCap(seat, EXTRA, {
      overageBehavior: "CHARGE_ORG",
      overageSurchargeBps: 10_000,
    });
  }
  const event = await prisma.overageEvent.findFirstOrThrow({
    where: { bookingUtilizationId: utilizationId },
    select: { id: true, paymentId: true },
  });
  return { ...seat, eventId: event.id, chargeId: event.paymentId! };
}
export type OrgChargedSeat = Awaited<ReturnType<typeof seedOrgChargedSeat>>;

/** The same seat reached later: ₹3,000 was journalled, then a session past the limit was scheduled and carved, after `beforeCarve`. */
export async function seedLaterCarvedSeat(
  rail: SeatRail,
  beforeCarve?: (parentId: string) => Promise<unknown>,
): Promise<CarvedSeat> {
  const { utilizationId, ...seat } = await seedOrgBooking(rail, SEAT);
  await journalSeat(seat, rail, SEAT);
  await beforeCarve?.(seat.parentId);
  await scheduleOverCap(seat, BASE, { overageBehavior: "CHARGE_MEMBER" });
  const event = await prisma.overageEvent.findFirstOrThrow({
    where: { bookingUtilizationId: utilizationId },
    select: {
      id: true,
      payment: { select: { id: true, paymentIntent: true } },
    },
  });
  return {
    ...seat,
    sideId: event.payment!.id,
    sideOrder: event.payment!.paymentIntent,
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
