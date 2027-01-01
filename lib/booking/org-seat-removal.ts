/** A learner removed by a manager of the organisation that hosts the webinar or class, and its activity log row. */
import type { Prisma } from "@prisma/client";

import { hasAnyOrgPermission } from "@/lib/auth/org-permissions";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { ROSTER_REMOVE_GRANTS } from "@/lib/enterprise/host-roster";
import { newId } from "@/lib/ids/new-id";
import type { PrismaLike } from "@/lib/prisma";
import type { OrgActor } from "./org-actor";

/** The caller's active membership of this organisation when its role may remove a learner; null otherwise. */
export async function hostOrgMembership(
  db: PrismaLike,
  organizationId: string,
  userId: string,
): Promise<OrgActor | null> {
  const membership = await db.orgMembership.findFirst({
    where: {
      userId,
      organizationId,
      status: "ACTIVE",
      organization: { status: { not: "DEACTIVATED" } },
    },
    select: { id: true, role: true },
  });
  return membership && hasAnyOrgPermission(membership, ROSTER_REMOVE_GRANTS)
    ? { organizationId, orgMembershipId: membership.id }
    : null;
}

export interface HostOrgRemover extends OrgActor {
  appointmentId: string;
  title: string;
  /** The plan's own expert, who may be the same person. */
  planExpertProfileId: string | null;
}

const PLAN = {
  select: { title: true, organizationId: true, expertProfileId: true },
} as const;

/** The caller as a manager of the organisation that hosts this webinar or class; null for anyone else. */
export async function hostOrgRemover(
  db: PrismaLike,
  event: { id: string } | { webinarId: string } | { classId: string },
  userId: string,
): Promise<HostOrgRemover | null> {
  // join-loading: allow shared helper whose client can be a transaction
  const booking = await db.appointment.findFirst({
    where: event,
    select: {
      id: true,
      webinar: { select: { webinarPlan: PLAN } },
      class: { select: { classPlan: PLAN } },
    },
  });
  const plan = booking?.webinar?.webinarPlan ?? booking?.class?.classPlan;
  if (!booking || !plan?.organizationId) return null;
  const actor = await hostOrgMembership(db, plan.organizationId, userId);
  return (
    actor && {
      ...actor,
      appointmentId: booking.id,
      title: plan.title,
      planExpertProfileId: plan.expertProfileId,
    }
  );
}

/** The activity log row of one removal, its reason in the words the log shows. It carries no amount: a refund is on the money side. */
export function removalLogEntry(
  remover: HostOrgRemover,
  removal: {
    removedUserId: string;
    conduct: boolean;
    reason: string | null;
    note?: string | null;
  },
) {
  return {
    // Minted here, so a second write of the same removal is a no-op.
    id: newId(),
    organizationId: remover.organizationId,
    actorOrgMembershipId: remover.orgMembershipId,
    category: "MEMBER",
    action: AUDIT_ACTIONS.MEMBER.EVENT_LEARNER_REMOVED,
    description: `Removed a learner from “${remover.title}”${removal.conduct ? " for conduct" : ""}${removal.reason ? `. Reason: ${removal.reason}` : ""}`,
    details: {
      appointmentId: remover.appointmentId,
      removedUserId: removal.removedUserId,
      conduct: removal.conduct,
      reason: removal.reason,
      note: removal.note ?? null,
    },
  } satisfies Prisma.OrgAuditLogCreateManyInput;
}
