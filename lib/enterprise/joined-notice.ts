import type { OrgRole, Persona } from "@prisma/client";
import { stageOrgWelcomeEmail } from "@/lib/email";
import type { StagedTrigger } from "@/lib/novu";
import { notifyAccountSecurityNotice } from "@/lib/novu/service";
import type { Tx } from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { memberRoleLabel } from "@/lib/labels/org-labels";

/** The page on which this member finds "Leave", by the permissions those pages show it on. */
function leavePage(member: { role: OrgRole; persona: Persona | null }): string {
  if (hasOrgPermission(member, "myProgram.read")) return "my-program";
  if (hasOrgPermission(member, "myArrangement.read")) return "compensation";
  return hasOrgPermission(member, "settings.manage")
    ? "settings/owners"
    : "members";
}

/**
 * Tells a person that they are now a member, by bell and email, and where to
 * leave. Staged in the transaction that creates the membership, whichever door
 * created it; the caller attempts both after the commit.
 */
export async function stageJoinedNoticesTx(
  tx: Tx,
  joined: {
    userId: string;
    orgMembershipId: string;
    organizationId: string;
    orgName: string;
    role: OrgRole;
    persona: Persona | null;
    /** What let them in, once per join: a membership row is used again on a rejoin. */
    joinedBy: string;
  },
) {
  const label = memberRoleLabel(joined.role, joined.persona);
  const base = `${getAppUrl()}/dashboard/organization/${joined.organizationId}`;
  const results =
    (await notifyAccountSecurityNotice(
      joined.userId,
      {
        kind: "ORGANIZATION_JOINED",
        message: `You joined ${joined.orgName} as ${label}.`,
        dashboardUrl: `${base}/home`,
      },
      `org-joined:${joined.joinedBy}`,
      { tx },
    )) ?? [];
  const bells: StagedTrigger[] = results.flatMap((r) =>
    r.success && r.staged ? [r.staged] : [],
  );
  const email = await stageOrgWelcomeEmail(
    {
      userId: joined.userId,
      orgMembershipId: joined.orgMembershipId,
      orgName: joined.orgName,
      role: label,
      dashboardUrl: `${base}/home`,
      leaveUrl: `${base}/${leavePage(joined)}`,
    },
    tx,
  );
  return { bells, email };
}
