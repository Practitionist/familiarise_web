/**
 * The two-person rule on an organisation's payout: the member who prepared one
 * approves it only while nobody else could. Read by the route that approves and
 * by the page that offers it, so both say the same.
 */
import type { Tx } from "@/lib/prisma";
import { rolesWithOrgPermission } from "@/lib/auth/org-permissions";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";

type ApprovalDb = Pick<Tx, "orgAuditLog" | "orgMembership">;

/**
 * Whoever prepared the payout: the actor on its PAYOUT_INITIATED row. Null for
 * one the schedule made, which has no human creator.
 */
export async function payoutPreparer(
  db: ApprovalDb,
  input: { orgId: string; payoutId: string },
): Promise<string | null> {
  const initiated = await db.orgAuditLog.findFirst({
    where: {
      organizationId: input.orgId,
      category: "PAYOUT",
      action: AUDIT_ACTIONS.PAYOUT.PAYOUT_INITIATED,
      details: { path: ["payoutId"], equals: input.payoutId },
    },
    select: { actorOrgMembershipId: true },
  });
  return initiated?.actorOrgMembershipId ?? null;
}

/** The ACTIVE members who hold `payouts.approve`. */
export const PAYOUT_APPROVERS = (orgId: string) => ({
  organizationId: orgId,
  status: "ACTIVE" as const,
  role: { in: rolesWithOrgPermission("payouts.approve") },
});

export type SelfApproval =
  "not-self" | "self-allowed" | "second-approver-required";

export async function classifySelfApproval(
  db: ApprovalDb,
  input: { orgId: string; payoutId: string; actorOrgMembershipId: string },
): Promise<SelfApproval> {
  if ((await payoutPreparer(db, input)) !== input.actorOrgMembershipId) {
    return "not-self";
  }
  const approvers = await db.orgMembership.count({
    where: PAYOUT_APPROVERS(input.orgId),
  });
  return approvers >= 2 ? "second-approver-required" : "self-allowed";
}
