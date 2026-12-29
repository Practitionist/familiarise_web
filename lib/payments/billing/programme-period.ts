// Which period of a member's programme a booking on a given day falls in, and what that period has used so far.
// The meter reads the seat that covers the day; a period whose seat does not exist yet is the one the cycle job
// (`jobs/billing/advance-program-cycles.ts`) will open.

import type { CoveredPlanType, Prisma } from "@prisma/client";
import type prisma from "@/lib/prisma";
import type { Tx } from "@/lib/prisma";
import { renewedEnd } from "@/lib/enterprise/contract-term";
import {
  chainAnchorDay,
  decideCycleTransition,
  nextPeriodEnd,
  resolveProgramCycle,
} from "@/lib/enterprise/cycle-engine";
import { isBillable } from "@/lib/enterprise/org-status";

/** The member's seats that cover `planType` on the day `at`. When two meet on it, the one that ends later counts. */
export function coveringSeatWhere(
  member: {
    orgMembershipId: string;
    organizationId: string;
    planType: CoveredPlanType;
  },
  at: Date,
) {
  return {
    orgMembershipId: member.orgMembershipId,
    status: "ACTIVE",
    periodStart: { lte: at },
    periodEnd: { gte: at },
    program: {
      status: "ACTIVE",
      OR: [
        { coveredPlanTypes: { isEmpty: true } },
        { coveredPlanTypes: { has: member.planType } },
      ],
      contract: {
        organizationId: member.organizationId,
        status: "ACTIVE",
        effectiveFrom: { lte: at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: at } }],
      },
    },
  } satisfies Prisma.ProgramAssignmentWhereInput;
}

const termSelect = { effectiveFrom: true, effectiveTo: true } as const;

/** A member's use this period, the limit it counts against, and what decides whether another period follows. */
export const programmeUseSelect = {
  id: true,
  orgMembershipId: true,
  engagementsUsed: true,
  consumedPaise: true,
  periodStart: true,
  periodEnd: true,
  rolledFromAssignment: { select: { periodStart: true } },
  program: {
    select: {
      name: true,
      type: true,
      archivedAt: true,
      contract: {
        select: {
          ...termSelect,
          organizationId: true,
          status: true,
          autoRenew: true,
          organization: { select: { status: true } },
          supersededContract: {
            select: { ...termSelect, supersessionReason: true },
          },
        },
      },
      licensedSeatConfig: {
        select: {
          cycle: true,
          overageBehavior: true,
          overageSurchargeBps: true,
          maxOveragePerCyclePaise: true,
          coveredEngagementsPerCycle: true,
          priceCapPerEngagementPaise: true,
        },
      },
      creditPoolConfig: {
        select: {
          cycle: true,
          overageBehavior: true,
          overageSurchargeBps: true,
          maxOveragePerCyclePaise: true,
          creditBudgetPaise: true,
          priceCapPerEngagementPaise: true,
        },
      },
    },
  },
} satisfies Prisma.ProgramAssignmentSelect;

export type ProgrammeUse = Prisma.Result<
  typeof prisma.programAssignment,
  { select: typeof programmeUseSelect },
  "findFirstOrThrow"
>;

/** The start of the period holding `at` that the cycle job will open for this seat; null when it closes it first. */
function laterPeriodStart(seat: ProgrammeUse, at: Date): Date | null {
  const { contract, ...program } = seat.program;
  const cycle = resolveProgramCycle(program);
  if (
    !cycle ||
    program.archivedAt ||
    !isBillable(contract.organization.status)
  ) {
    return null;
  }
  let period = { start: seat.periodStart, end: seat.periodEnd };
  let previousStart = seat.rolledFromAssignment?.periodStart;
  let term = {
    effectiveFrom: contract.effectiveFrom,
    effectiveTo: contract.effectiveTo,
  };
  let replaced =
    contract.supersededContract?.supersessionReason === "RENEWAL"
      ? contract.supersededContract
      : null;
  while (period.end <= at) {
    const start = period.end;
    const end = nextPeriodEnd(
      start,
      cycle,
      chainAnchorDay(period.start, previousStart),
    );
    // A contract that renews itself does so before the seats under it move on.
    while (
      contract.autoRenew &&
      term.effectiveTo &&
      term.effectiveTo <= start
    ) {
      const { effectiveFrom, effectiveTo } = term;
      const renewed = renewedEnd({ effectiveFrom, effectiveTo }, replaced);
      if (renewed <= effectiveTo) return null;
      replaced = { ...term, supersessionReason: "RENEWAL" };
      term = { effectiveFrom: effectiveTo, effectiveTo: renewed };
    }
    const { action } = decideCycleTransition({
      successorPeriodStart: start,
      successorPeriodEnd: end,
      contractStatus: contract.status,
      contractAutoRenew: contract.autoRenew,
      contractEffectiveTo: term.effectiveTo,
    });
    if (action === "CLOSE") return null;
    previousStart = period.start;
    period = { start, end };
  }
  return period.start;
}

/**
 * The use and limit of the period a mentorship starting on `startsAt` falls in, and that period's start when it
 * comes after today's. A period with no seat yet is unused. With no start, or no period to come, it is today's.
 */
export async function programmeUseFrom(
  db: Pick<Tx, "programAssignment">,
  today: ProgrammeUse,
  startsAt: Date | null,
): Promise<{ use: ProgrammeUse; from: Date | null }> {
  if (!startsAt || startsAt < today.periodEnd)
    return { use: today, from: null };
  const given = await db.programAssignment.findFirst({
    relationLoadStrategy: "join",
    where: {
      ...coveringSeatWhere(
        {
          orgMembershipId: today.orgMembershipId,
          organizationId: today.program.contract.organizationId,
          planType: "MENTORSHIP",
        },
        startsAt,
      ),
      // A seat ending at that moment gives way to the period that begins with it.
      periodEnd: { gt: startsAt },
    },
    orderBy: { periodEnd: "desc" },
    select: programmeUseSelect,
  });
  if (given) return { use: given, from: given.periodStart };
  const from = laterPeriodStart(today, startsAt);
  if (!from) return { use: today, from: null };
  return { use: { ...today, engagementsUsed: 0, consumedPaise: 0 }, from };
}
