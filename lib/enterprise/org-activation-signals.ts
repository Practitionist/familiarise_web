/**
 * Server-side companion to org-activation.ts — the few extra reads the
 * analytics payload doesn't already carry. Lives apart from the pure model so
 * client components can import the derivations without pulling prisma (→ pg →
 * node builtins) into the browser bundle.
 */
import prisma from "@/lib/prisma";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { sumPaise } from "@/lib/payments/utils/money";
import { countSuspendedMemberUpcomingSessions } from "@/lib/enterprise/suspended-member-sessions";
import { readInvitationEmailDelivery } from "@/lib/enterprise/invitation-email";
import type {
  CappedProgram,
  ExpiringContract,
} from "@/lib/enterprise/org-activation";
import { countOrgBookingsWithoutTime } from "@/lib/data/org-pending-requests";
import {
  buyerAddressProblem,
  INVOICE_PARTIES_ORG_SELECT,
  invoiceParties,
} from "@/lib/payments/billing/invoice-parties";
import { orgBuyerCountry } from "@/lib/compliance/gst";
import type { ProgramType } from "@prisma/client";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Kept bounded: aggregate counts, one capped assignment scan for the cap-near
 * signal and one capped read of pending invitations.
 */
export async function resolveActivationSignals(orgId: string): Promise<{
  hasContract: boolean;
  hasActiveContract: boolean;
  contractExpiringSoonCount: number;
  expiringContract: ExpiringContract | null;
  buyerAddressComplete: boolean;
  pendingOverageCount: number;
  pendingOveragePaise: number;
  stuckPayoutCount: number;
  cappedProgram: CappedProgram | null;
  suspendedMemberUpcomingCount: number;
  pendingInvitationCount: number;
  unsentInvitationCount: number;
  unscheduledPaidCount: number;
  unscheduledOldestAt: string | null;
}> {
  const now = new Date();
  const soon = new Date(now.getTime() + THIRTY_DAYS_MS);

  const [
    contractCount,
    activeContractCount,
    expiring,
    org,
    overageAgg,
    stuckPayoutCount,
    meteredAssignments,
    suspendedMemberUpcomingCount,
    pendingInvitations,
    withoutTime,
  ] = await Promise.all([
    prisma.contract.count({ where: { organizationId: orgId } }),
    prisma.contract.count({
      where: { organizationId: orgId, status: "ACTIVE" },
    }),
    prisma.contract.findMany({
      relationLoadStrategy: "join",
      where: {
        organizationId: orgId,
        status: "ACTIVE",
        effectiveTo: { gte: now, lte: soon },
      },
      orderBy: { effectiveTo: "asc" },
      take: 20,
      select: { effectiveTo: true, _count: { select: { programs: true } } },
    }),
    prisma.organization.findUnique({
      relationLoadStrategy: "join",
      where: { id: orgId },
      select: { dataResidencyRegion: true, ...INVOICE_PARTIES_ORG_SELECT },
    }),
    prisma.overageEvent.aggregate({
      where: {
        programAssignment: { program: { contract: { organizationId: orgId } } },
        chargeStatus: { in: ["PENDING", "ACCRUED"] },
      },
      _count: { _all: true },
      _sum: { marginalPaise: true },
    }),
    ENABLE_LIVE_PAYOUTS
      ? Promise.resolve(0)
      : prisma.organizationPayout.count({
          where: { organizationId: orgId, status: "PROCESSING" },
        }),
    // Cap-near: scan active in-window assignments + their program meter (a
    // future row is 0% by definition — skip it). Bounded take — an org with
    // >500 live assignments is past the point this banner matters.
    prisma.programAssignment.findMany({
      relationLoadStrategy: "join",
      where: {
        status: "ACTIVE",
        periodStart: { lte: now },
        program: { contract: { organizationId: orgId }, status: "ACTIVE" },
        periodEnd: { gte: now },
      },
      take: 500,
      select: {
        programId: true,
        periodEnd: true,
        engagementsUsed: true,
        consumedPaise: true,
        program: {
          select: {
            name: true,
            type: true,
            licensedSeatConfig: {
              select: { coveredEngagementsPerCycle: true },
            },
            creditPoolConfig: { select: { creditBudgetPaise: true } },
          },
        },
      },
    }),
    // #1527 decision 6 — booked sessions of suspended members.
    countSuspendedMemberUpcomingSessions(orgId, now),
    prisma.invitation.findMany({
      where: {
        organizationId: orgId,
        status: "PENDING",
        expiresAt: { gte: now },
      },
      take: 1000,
      select: { id: true },
    }),
    countOrgBookingsWithoutTime(orgId),
  ]);

  const delivery = await readInvitationEmailDelivery(
    prisma,
    pendingInvitations.map((i) => i.id),
  );
  const unsentInvitationCount = pendingInvitations.filter(
    (i) => (delivery.get(i.id) ?? "not_sent") === "not_sent",
  ).length;
  const soonest = expiring[0];

  return {
    hasContract: contractCount > 0,
    hasActiveContract: activeContractCount > 0,
    contractExpiringSoonCount: expiring.length,
    expiringContract: soonest?.effectiveTo
      ? {
          endsAt: soonest.effectiveTo.toISOString(),
          programCount: soonest._count.programs,
        }
      : null,
    buyerAddressComplete:
      !!org &&
      buyerAddressProblem(invoiceParties(org, null), orgBuyerCountry(org)) ===
        null,
    pendingOverageCount: overageAgg._count._all,
    pendingOveragePaise: sumPaise(overageAgg._sum.marginalPaise),
    stuckPayoutCount,
    cappedProgram: fullestProgram(meteredAssignments),
    suspendedMemberUpcomingCount,
    pendingInvitationCount: pendingInvitations.length,
    unsentInvitationCount,
    unscheduledPaidCount: withoutTime.count,
    unscheduledOldestAt: withoutTime.oldestRequestedAt,
  };
}

interface MeteredAssignment {
  programId: string;
  periodEnd: Date;
  engagementsUsed: number;
  consumedPaise: number;
  program: {
    name: string;
    type: ProgramType;
    licensedSeatConfig: { coveredEngagementsPerCycle: number | null } | null;
    creditPoolConfig: { creditBudgetPaise: number } | null;
  };
}

/**
 * The program that has used most of what its live places give together; a
 * program with no limit has no share to report.
 */
function fullestProgram(
  assignments: MeteredAssignment[],
): CappedProgram | null {
  const programs = new Map<string, CappedProgram>();
  for (const a of assignments) {
    const money = a.program.type === "CREDIT_POOL";
    const each = money
      ? a.program.creditPoolConfig?.creditBudgetPaise
      : a.program.licensedSeatConfig?.coveredEngagementsPerCycle;
    if (!each || each <= 0) continue;
    const row = programs.get(a.programId) ?? {
      name: a.program.name,
      unit: money ? ("RUPEES" as const) : ("SESSIONS" as const),
      used: 0,
      total: 0,
      percent: 0,
      periodEnd: a.periodEnd.toISOString(),
    };
    row.used += money ? a.consumedPaise : a.engagementsUsed;
    row.total += each;
    row.percent = (row.used / row.total) * 100;
    programs.set(a.programId, row);
  }
  return (
    [...programs.values()].sort((a, b) => b.percent - a.percent)[0] ?? null
  );
}
