import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";

type PlanTx = Pick<
  Tx,
  "consultationPlan" | "mentorshipPlan" | "webinarPlan" | "classPlan"
>;

interface OrgExpert {
  organizationId: string;
  expertProfileId: string;
}

async function setArchivedAt(
  tx: PlanTx,
  { organizationId, expertProfileId }: OrgExpert,
  from: Date | null,
  to: Date | null,
): Promise<number> {
  const args = {
    where: { organizationId, expertProfileId, archivedAt: from },
    data: { archivedAt: to },
  };
  const written = [
    await tx.consultationPlan.updateMany(args),
    await tx.mentorshipPlan.updateMany(args),
    await tx.webinarPlan.updateMany(args),
    await tx.classPlan.updateMany(args),
  ];
  return written.reduce((sum, { count }) => sum + count, 0);
}

/** What a withdrawal leaves in the audit row, so a reinstatement returns exactly those plans. */
export interface WithdrawnPlans {
  plansWithdrawn: number;
  plansWithdrawnAt: string;
}

/** Takes an expert's plans at this organisation off sale: nobody can host a new booking on them. */
export async function withdrawExpertPlans(
  tx: PlanTx,
  expert: OrgExpert,
  now: Date,
): Promise<WithdrawnPlans | null> {
  const count = await setArchivedAt(tx, expert, null, now);
  return count > 0
    ? { plansWithdrawn: count, plansWithdrawnAt: now.toISOString() }
    : null;
}

const withdrawalSchema = z.object({ plansWithdrawnAt: z.coerce.date() });

/**
 * Puts back on sale the plans this member's suspension withdrew. A plan the
 * organisation archived itself carries another time and stays archived.
 */
export async function restoreWithdrawnPlans(
  tx: PlanTx & Pick<Tx, "orgAuditLog">,
  expert: OrgExpert,
  orgMembershipId: string,
): Promise<number> {
  const suspension = await tx.orgAuditLog.findFirst({
    where: {
      organizationId: expert.organizationId,
      targetOrgMembershipId: orgMembershipId,
      action: AUDIT_ACTIONS.MEMBER.STATUS_CHANGE,
    },
    orderBy: { createdAt: "desc" },
    select: { details: true },
  });
  const withdrawal = withdrawalSchema.safeParse(suspension?.details);
  if (!withdrawal.success) return 0;
  return setArchivedAt(tx, expert, withdrawal.data.plansWithdrawnAt, null);
}
