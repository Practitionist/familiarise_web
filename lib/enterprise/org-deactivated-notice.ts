import type { Tx } from "@/lib/prisma";
import { rolesWithOrgPermission } from "@/lib/auth/org-permissions";
import { stageOrgMembershipChangedEmail } from "@/lib/email/senders/onboarding";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";

/**
 * In the soft-delete transaction: tell the organisation's other active catalogue
 * managers that it was deactivated, one bell and one email each. Left to the relays.
 */
export async function stageOrgDeactivatedNotices(
  tx: Tx,
  args: {
    organizationId: string;
    orgName: string;
    /** The member who closed it; never told about their own action. */
    actorUserId: string;
    actorName: string;
  },
): Promise<void> {
  const managers = await tx.orgMembership.findMany({
    where: {
      organizationId: args.organizationId,
      status: "ACTIVE",
      role: { in: rolesWithOrgPermission("catalog.manage") },
      userId: { not: args.actorUserId },
    },
    select: { id: true, userId: true },
  });
  if (managers.length === 0) return;
  const dashboardUrl = "/dashboard";
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.ORG_DEACTIVATED,
    recipients: managers.map((m) => m.userId),
    payload: {
      ...notificationScope(args.organizationId, args.orgName),
      orgName: args.orgName,
      deactivatedByName: args.actorName,
      dashboardUrl,
    },
    dedupeKey: `org-deactivated:${args.organizationId}`,
    entityRef: `organization:${args.organizationId}`,
  });
  for (const manager of managers) {
    await stageOrgMembershipChangedEmail(
      {
        userId: manager.userId,
        orgMembershipId: manager.id,
        kind: "ORG_DEACTIVATED",
        orgName: args.orgName,
        actorName: args.actorName,
        dashboardUrl,
      },
      tx,
    );
  }
}
