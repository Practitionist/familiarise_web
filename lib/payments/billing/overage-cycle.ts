import type { PrismaLike } from "@/lib/prisma";
import { sumPaise } from "@/lib/payments/utils/money";

/**
 * Over-cap total this cycle has already charged, without tax: what the per-cycle ceiling is measured from.
 * A seat re-assigned in the same period keeps its earlier total; reversed and failed events do not count.
 */
export async function cycleOverageSoFarPaise(
  db: Pick<PrismaLike, "programAssignment" | "overageEvent">,
  programAssignmentId: string,
): Promise<number> {
  const current = await db.programAssignment.findUnique({
    where: { id: programAssignmentId },
    select: {
      periodStart: true,
      rolledFromAssignment: {
        select: { id: true, status: true, periodStart: true },
      },
    },
  });
  const from = current?.rolledFromAssignment;
  const carriedOver =
    from?.status === "CANCELLED" &&
    from.periodStart.getTime() === current?.periodStart.getTime();
  const soFar = await db.overageEvent.aggregate({
    where: {
      programAssignmentId: carriedOver
        ? { in: [programAssignmentId, from.id] }
        : programAssignmentId,
      chargeStatus: { notIn: ["REVERSED", "FAILED"] },
    },
    _sum: { basePaise: true, surchargePaise: true },
  });
  return sumPaise(soFar._sum.basePaise) + sumPaise(soFar._sum.surchargePaise);
}
