/**
 * What the Overview shows a member of their own: sessions ahead, what a learner
 * has left and owes, and an expert's split and requests. Read per request; money
 * state is never cached. Auth stays at the call site.
 */
import type { CoveredPlanType, BillingCycle } from "@prisma/client";
import prisma from "@/lib/prisma";
import { resolveEffectiveRateCard } from "@/lib/api/organizations/rate-card";
import { getOrgMemberUpcoming } from "@/lib/data/org-appointments";
import { countRequestsToAnswer } from "@/lib/data/needs-you";
import { toPlain } from "@/lib/data/serialize";

export interface MemberAllowance {
  id: string;
  name: string;
  covers: CoveredPlanType[];
  cycle: BillingCycle | null;
  periodEnd: Date;
  unit: "SESSIONS" | "RUPEES";
  used: number;
  /** Null when the program sets no limit. */
  total: number | null;
}

async function readAllowances(
  orgId: string,
  orgMembershipId: string,
  now: Date,
): Promise<MemberAllowance[]> {
  const rows = await prisma.programAssignment.findMany({
    relationLoadStrategy: "join",
    where: {
      orgMembershipId,
      status: "ACTIVE",
      periodStart: { lte: now },
      periodEnd: { gte: now },
      program: { contract: { organizationId: orgId }, status: "ACTIVE" },
    },
    orderBy: { periodStart: "desc" },
    take: 20,
    select: {
      id: true,
      periodEnd: true,
      engagementsUsed: true,
      consumedPaise: true,
      program: {
        select: {
          name: true,
          type: true,
          coveredPlanTypes: true,
          licensedSeatConfig: {
            select: { cycle: true, coveredEngagementsPerCycle: true },
          },
          creditPoolConfig: {
            select: { cycle: true, creditBudgetPaise: true },
          },
        },
      },
    },
  });
  return rows.map(({ program, ...row }) => {
    const money = program.type === "CREDIT_POOL";
    const config = money
      ? program.creditPoolConfig
      : program.licensedSeatConfig;
    return {
      id: row.id,
      name: program.name,
      covers: program.coveredPlanTypes,
      cycle: config?.cycle ?? null,
      periodEnd: row.periodEnd,
      unit: money ? "RUPEES" : "SESSIONS",
      used: money ? row.consumedPaise : row.engagementsUsed,
      total: money
        ? (program.creditPoolConfig?.creditBudgetPaise ?? null)
        : (program.licensedSeatConfig?.coveredEngagementsPerCycle ?? null),
    };
  });
}

/** Extra sessions of this organisation's programs the member has to pay for themselves (`/dashboard/overage`). */
async function readOwedExtras(orgId: string, userId: string) {
  const rows = await prisma.overageEvent.findMany({
    relationLoadStrategy: "join",
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: { in: ["PENDING", "FAILED"] },
      payment: { is: { userId } },
      programAssignment: { program: { contract: { organizationId: orgId } } },
    },
    select: {
      marginalPaise: true,
      programAssignment: { select: { program: { select: { name: true } } } },
    },
  });
  return {
    count: rows.length,
    paise: rows.reduce((sum, r) => sum + r.marginalPaise, 0),
    programs: [...new Set(rows.map((r) => r.programAssignment.program.name))],
  };
}

export async function getOrgMemberOverview(params: {
  orgId: string;
  userId: string;
  orgMembershipId: string;
  expertProfileId: string | null;
  rateCardOverrideId: string | null;
  isLearner: boolean;
  isExpert: boolean;
}) {
  const { orgId, userId, orgMembershipId, expertProfileId } = params;
  const now = new Date();
  const [upcoming, allowances, owed, split, requestCount] = await Promise.all([
    getOrgMemberUpcoming(orgId, userId, now),
    params.isLearner ? readAllowances(orgId, orgMembershipId, now) : [],
    params.isLearner ? readOwedExtras(orgId, userId) : null,
    params.isExpert
      ? resolveEffectiveRateCard(prisma, {
          orgId,
          membershipOverrideId: params.rateCardOverrideId,
          at: now,
        })
      : null,
    params.isExpert && expertProfileId
      ? countRequestsToAnswer({
          expertProfileId,
          orgScope: { kind: "org", orgId },
        })
      : 0,
  ]);
  return toPlain({
    sessions: upcoming.items,
    allowances,
    owed,
    expertShareBps: split?.expertBps ?? null,
    requestCount,
  });
}

export type OrgMemberOverview = Awaited<
  ReturnType<typeof getOrgMemberOverview>
>;
