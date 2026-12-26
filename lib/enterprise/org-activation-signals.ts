/**
 * Server-side companion to org-activation.ts — the few extra reads the
 * analytics payload doesn't already carry. Lives apart from the pure model so
 * client components can import the derivations without pulling prisma (→ pg →
 * node builtins) into the browser bundle.
 */
import * as Sentry from "@sentry/nextjs";

import prisma from "@/lib/prisma";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { splitUse } from "@/lib/enterprise/program-usage";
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
 * What the analytics payload carries for the Overview. A null field is one the
 * viewer's role may not read, or one that could not be read; it is never zero.
 */
export interface OrgActivationSignals {
  hasContract: boolean;
  hasActiveContract: boolean;
  contractExpiringSoonCount: number | null;
  expiringContract: ExpiringContract | null;
  buyerAddressComplete: boolean | null;
  pendingOverageCount: number | null;
  pendingOveragePaise: number | null;
  overageProgramId?: string | null;
  stuckPayoutCount: number | null;
  cappedProgram: CappedProgram | null;
  suspendedMemberUpcomingCount: number;
  pendingInvitationCount: number | null;
  unsentInvitationCount: number | null;
  unscheduledPaidCount: number | null;
  unscheduledOldestAt: string | null;
}

/**
 * Invitations no email went out for, a capped send included. Null when delivery
 * could not be read, so the rest of the Overview still answers.
 */
async function countUnsentInvitations(ids: string[]): Promise<number | null> {
  try {
    const delivery = await readInvitationEmailDelivery(prisma, ids);
    return ids.filter((id) => {
      const state = delivery.get(id) ?? "not_sent";
      return state === "not_sent" || state === "daily_limit";
    }).length;
  } catch (error) {
    Sentry.captureException(error, { tags: { subsystem: "enterprise" } });
    return null;
  }
}

/** Aggregate counts, one capped assignment scan and the pending invitation ids. */
export async function resolveActivationSignals(
  orgId: string,
): Promise<OrgActivationSignals> {
  const now = new Date();
  const soon = new Date(now.getTime() + THIRTY_DAYS_MS);

  const expiringWhere = {
    organizationId: orgId,
    status: "ACTIVE" as const,
    effectiveTo: { gte: now, lte: soon },
  };
  const [
    contractCount,
    activeContractCount,
    expiringCount,
    soonest,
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
    prisma.contract.count({ where: expiringWhere }),
    prisma.contract.findFirst({
      relationLoadStrategy: "join",
      where: expiringWhere,
      orderBy: { effectiveTo: "asc" },
      select: {
        id: true,
        effectiveTo: true,
        _count: { select: { programs: true } },
      },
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
    // Booked sessions of suspended members.
    countSuspendedMemberUpcomingSessions(orgId, now),
    prisma.invitation.findMany({
      where: {
        organizationId: orgId,
        status: "PENDING",
        expiresAt: { gte: now },
      },
      select: { id: true },
    }),
    countOrgBookingsWithoutTime(orgId),
  ]);

  // Read only when something is pending, to send "Review" to that program.
  const overageProgramId =
    overageAgg._count._all > 0 ? await onlyOverageProgram(orgId) : null;
  const unsentInvitationCount = await countUnsentInvitations(
    pendingInvitations.map((i) => i.id),
  );

  return {
    hasContract: contractCount > 0,
    hasActiveContract: activeContractCount > 0,
    contractExpiringSoonCount: expiringCount,
    expiringContract: soonest?.effectiveTo
      ? {
          id: soonest.id,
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
    overageProgramId,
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

/** The program every pending extra session is on; null when they span several. */
async function onlyOverageProgram(orgId: string): Promise<string | null> {
  const programs = await prisma.program.findMany({
    where: {
      contract: { organizationId: orgId },
      assignments: {
        some: {
          overageEvents: {
            some: { chargeStatus: { in: ["PENDING", "ACCRUED"] } },
          },
        },
      },
    },
    take: 2,
    select: { id: true },
  });
  return programs.length === 1 ? programs[0].id : null;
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
      programId: a.programId,
      name: a.program.name,
      unit: money ? ("RUPEES" as const) : ("SESSIONS" as const),
      used: 0,
      total: 0,
      percent: 0,
      periodEnd: a.periodEnd.toISOString(),
    };
    // Places can end on different days; the first to end is the deadline.
    if (a.periodEnd.toISOString() < row.periodEnd) {
      row.periodEnd = a.periodEnd.toISOString();
    }
    const used = money ? a.consumedPaise : a.engagementsUsed;
    row.used += splitUse(used, each).included;
    row.total += each;
    row.percent = (row.used / row.total) * 100;
    programs.set(a.programId, row);
  }
  return (
    [...programs.values()].sort((a, b) => b.percent - a.percent)[0] ?? null
  );
}
