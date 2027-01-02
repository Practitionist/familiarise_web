import type { CoveredPlanType, Prisma } from "@prisma/client";
import { max } from "date-fns";

import type { PrismaLike } from "@/lib/prisma";

interface SeatOf {
  orgMembershipId: string;
  organizationId: string;
  planType: CoveredPlanType;
}

/** The member's live seats of this organisation that cover `planType`, whatever their days. */
function liveSeatWhere(
  { orgMembershipId, organizationId, planType }: SeatOf,
  contract: Prisma.ContractWhereInput,
) {
  return {
    orgMembershipId,
    status: "ACTIVE",
    program: {
      status: "ACTIVE",
      OR: [
        { coveredPlanTypes: { isEmpty: true } },
        { coveredPlanTypes: { has: planType } },
      ],
      contract: { organizationId, status: "ACTIVE", ...contract },
    },
  } satisfies Prisma.ProgramAssignmentWhereInput;
}

/** The member's seats that cover `planType` on the day `at`. When two meet on it, the one that ends later counts. */
export function coveringSeatWhere(member: SeatOf, at: Date) {
  return {
    ...liveSeatWhere(member, {
      effectiveFrom: { lte: at },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: at } }],
    }),
    periodStart: { lte: at },
    periodEnd: { gte: at },
  } satisfies Prisma.ProgramAssignmentWhereInput;
}

/**
 * When a member with no covering seat now is first covered: the later of the seat's start and its contract's. Null when
 * no seat of theirs will start, or its contract ends first.
 */
export async function coverStartsAt(
  db: Pick<PrismaLike, "programAssignment">,
  member: SeatOf,
  now: Date,
): Promise<Date | null> {
  const seats = await db.programAssignment.findMany({
    relationLoadStrategy: "join",
    where: { ...liveSeatWhere(member, {}), periodEnd: { gte: now } },
    select: {
      periodStart: true,
      periodEnd: true,
      program: {
        select: {
          contract: { select: { effectiveFrom: true, effectiveTo: true } },
        },
      },
    },
  });
  const starts = seats.flatMap(({ periodStart, periodEnd, program }) => {
    const { effectiveFrom, effectiveTo } = program.contract;
    const start = max([periodStart, effectiveFrom]);
    const covers =
      start > now &&
      start <= periodEnd &&
      (effectiveTo === null || start <= effectiveTo);
    return covers ? [start] : [];
  });
  return starts.toSorted((a, b) => a.getTime() - b.getTime())[0] ?? null;
}
