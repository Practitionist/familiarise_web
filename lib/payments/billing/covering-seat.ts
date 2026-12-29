import type { CoveredPlanType, Prisma } from "@prisma/client";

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
