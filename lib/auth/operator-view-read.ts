import { Prisma } from "@prisma/client";

import {
  VIEW_DASHBOARD_ACTION,
  type DashboardKind,
} from "@/lib/dashboard/dashboard-view";
import prisma from "@/lib/prisma";
import { renderMemo } from "@/lib/render-memo";
import { isId } from "@/schemas/common/id";

const PROFILE_TABLE: Record<DashboardKind, Prisma.Sql> = {
  expert: Prisma.sql`"ExpertProfile"`,
  learner: Prisma.sql`"LearnerProfile"`,
};

/**
 * Whose dashboard this is and when this operator last recorded a reason for
 * opening it, in one statement per render; null when no such profile exists.
 */
export const readOperatorView = renderMemo(async function readOperatorView(
  kind: DashboardKind,
  profileId: string,
  operatorId: string,
): Promise<{ ownerUserId: string; viewedAt: Date | null } | null> {
  if (!isId(profileId)) return null;
  const [row] = await prisma.$queryRaw<
    { ownerUserId: string; viewedAt: Date | null }[]
  >`
    SELECT p."userId" AS "ownerUserId", (
      SELECT max(l."createdAt")
      FROM "OpsActionLog" l
      WHERE l."targetKind" = 'User'
        AND l."targetId" = p."userId"::text
        AND l."actorUserId" = ${operatorId}::uuid
        AND l."action" = ${VIEW_DASHBOARD_ACTION}
        AND l."after"->>'facet' = ${kind}
    ) AS "viewedAt"
    FROM ${PROFILE_TABLE[kind]} p
    WHERE p."id" = ${profileId}::uuid`;
  return row ?? null;
});
