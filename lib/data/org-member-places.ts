/** One member's places on programs that are running now or still to start. */
import prisma from "@/lib/prisma";
import { splitUse } from "@/lib/enterprise/program-usage";

export async function readMemberPlaces(
  orgMembershipId: string,
  now: Date = new Date(),
) {
  const places = await prisma.programAssignment.findMany({
    relationLoadStrategy: "join",
    where: { orgMembershipId, status: "ACTIVE", periodEnd: { gte: now } },
    orderBy: { periodStart: "desc" },
    select: {
      id: true,
      periodEnd: true,
      engagementsUsed: true,
      consumedPaise: true,
      program: {
        select: {
          id: true,
          name: true,
          type: true,
          licensedSeatConfig: {
            select: { coveredEngagementsPerCycle: true },
          },
          creditPoolConfig: { select: { creditBudgetPaise: true } },
        },
      },
    },
  });
  return places.map(({ program, ...place }) => {
    const pool = program.type === "CREDIT_POOL";
    const total = pool
      ? Number(program.creditPoolConfig?.creditBudgetPaise ?? 0)
      : (program.licensedSeatConfig?.coveredEngagementsPerCycle ?? null);
    const used = pool ? Number(place.consumedPaise) : place.engagementsUsed;
    return {
      assignmentId: place.id,
      programId: program.id,
      name: program.name,
      periodEnd: place.periodEnd.toISOString(),
      unit: pool ? ("RUPEES" as const) : ("SESSIONS" as const),
      total,
      ...splitUse(used, total),
    };
  });
}
export type MemberPlace = Awaited<ReturnType<typeof readMemberPlaces>>[number];
