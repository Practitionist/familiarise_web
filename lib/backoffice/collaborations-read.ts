import type { CollaboratorStatus, Prisma } from "@prisma/client";
import { ROLE_INFO } from "@/lib/collaborators/roles";
import { bpsToPercent } from "@/lib/collaborators/rules";
import prisma, { type PrismaLike } from "@/lib/prisma";

/** How many of an expert's collaborations User 360 lists. */
export const EXPERT_COLLABORATIONS_TAKE = 50;

const PERSON = { id: true, name: true, email: true } as const;
const PLAN = {
  title: true,
  organization: { select: { name: true } },
} as const;

const SELECT = {
  id: true,
  role: true,
  revenueShareBps: true,
  status: true,
  acceptedAt: true,
  endedAt: true,
  webinarPlanId: true,
  classPlanId: true,
  webinarPlan: { select: PLAN },
  classPlan: { select: PLAN },
  endedBy: { select: PERSON },
} satisfies Prisma.CollaboratorSelect;

/** One collaboration as User 360 shows it on the expert's page. */
export interface ExpertCollaboration {
  id: string;
  planType: "webinar" | "class";
  planTitle: string;
  /** The organisation that owns the plan; null on an expert's own plan. */
  organizationName: string | null;
  roleLabel: string;
  sharePercent: number;
  status: CollaboratorStatus;
  acceptedAt: Date | null;
  endedAt: Date | null;
  /** Null when the platform ended it, or it has not ended. */
  endedBy: { id: string; name: string | null; email: string | null } | null;
}

/** One expert's invitations and team places, the most recently changed first, in one joined read. */
export async function readExpertCollaborations(
  expertProfileId: string,
  db: Pick<PrismaLike, "collaborator"> = prisma,
): Promise<ExpertCollaboration[]> {
  const found = await db.collaborator.findMany({
    relationLoadStrategy: "join",
    where: { expertProfileId },
    select: SELECT,
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: EXPERT_COLLABORATIONS_TAKE,
  });
  return found.map((row): ExpertCollaboration => {
    const plan = row.webinarPlan ?? row.classPlan;
    return {
      id: row.id,
      planType: row.webinarPlanId ? "webinar" : "class",
      planTitle: plan?.title ?? "",
      organizationName: plan?.organization?.name ?? null,
      roleLabel: ROLE_INFO[row.role].label,
      sharePercent: bpsToPercent(row.revenueShareBps),
      status: row.status,
      acceptedAt: row.acceptedAt,
      endedAt: row.endedAt,
      endedBy: row.endedBy,
    };
  });
}
