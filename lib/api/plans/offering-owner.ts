import { NextResponse } from "next/server";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import {
  type CollaboratorWindow,
  findWindowOutsideHours,
  publishedHoursSentence,
} from "@/lib/collaborators/availability";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  activeOrgExpertWhere,
  isActiveOrgExpert,
} from "@/lib/enterprise/membership-guards";
import prisma, { type Tx } from "@/lib/prisma";
import { resolveViewerZone } from "@/lib/time/viewer-zone";

interface OfferingOwner {
  /** The delivering expert's user: seated on the sessions, and whose calendar they take. */
  hostUserId: string;
  hostTimezone: string | null;
  /**
   * How a manager who picks for this expert reads them; undefined when the caller is the
   * expert, who alone may go outside their own published hours.
   */
  hostNamedAs: string | undefined;
  /** Set when an organisation, not the expert, owns the new plan. */
  organization: { id: string; actorOrgMembershipId: string } | null;
  /** The plan columns an owning organisation adds. */
  planOwnership:
    | {
        organization: { connect: { id: string } };
        visibility: "ORG_AND_PUBLIC";
      }
    | Record<string, never>;
}

const EXPERT_NOT_ACTIVE = {
  code: "NOT_ACTIVE_ORG_EXPERT",
  message:
    "This expert is not active in your organization. Choose another expert.",
} as const;

/**
 * Who a new webinar or class belongs to: the caller's own expert profile, or the
 * organisation whose catalog the caller manages, delivered by one of its active experts.
 */
export async function resolveOfferingOwner({
  noun,
  expertProfileId,
  organizationId,
  sessionUserId,
}: {
  noun: "webinars" | "classes";
  expertProfileId: string;
  organizationId: string | undefined;
  sessionUserId: string;
}): Promise<{ error: NextResponse } | { error?: never; owner: OfferingOwner }> {
  if (!organizationId) {
    const profile = await prisma.expertProfile.findFirst({
      where: { id: expertProfileId, userId: sessionUserId },
      select: { user: { select: { timezone: true } } },
    });
    if (!profile) {
      return {
        error: NextResponse.json(
          {
            error: `You do not have permission to create ${noun} for this consultant profile`,
          },
          { status: 403 },
        ),
      };
    }
    return {
      owner: {
        hostUserId: sessionUserId,
        hostTimezone: profile.user?.timezone ?? null,
        hostNamedAs: undefined,
        organization: null,
        planOwnership: {},
      },
    };
  }

  const access = await requireOrgAccess(organizationId, {
    permission: "catalog.manage",
    canHost: true,
    requireActive: true,
  });
  if (access.error) return { error: access.error };
  const expert = await prisma.orgMembership.findFirst({
    where: activeOrgExpertWhere(organizationId, expertProfileId),
    select: {
      userId: true,
      user: { select: { name: true, timezone: true } },
    },
  });
  if (!expert) {
    return {
      error: NextResponse.json(
        { error: EXPERT_NOT_ACTIVE.message, code: EXPERT_NOT_ACTIVE.code },
        { status: 409 },
      ),
    };
  }
  return {
    owner: {
      hostUserId: expert.userId,
      hostTimezone: expert.user.timezone,
      hostNamedAs:
        expert.userId === sessionUserId
          ? undefined
          : (expert.user.name ?? "The expert"),
      organization: {
        id: organizationId,
        actorOrgMembershipId: access.member.id,
      },
      planOwnership: {
        organization: { connect: { id: organizationId } },
        visibility: "ORG_AND_PUBLIC",
      },
    },
  };
}

/**
 * An organisation's new plan, inside the Serializable transaction that creates it: re-reads the
 * expert, so a removal that crosses the create aborts one of the two, refuses a manager's pick
 * outside the expert's published hours, and writes the audit row.
 */
export async function recordOrgOfferingInTx(
  tx: Tx,
  owner: OfferingOwner,
  kind: "WEBINAR" | "CLASS",
  plan: { id: string; title: string },
  expertProfileId: string,
  windows: readonly CollaboratorWindow[],
): Promise<void> {
  const { organization } = owner;
  if (!organization) return;
  if (!(await isActiveOrgExpert(tx, organization.id, expertProfileId))) {
    throw new BookingRuleError(
      EXPERT_NOT_ACTIVE.code,
      EXPERT_NOT_ACTIVE.message,
    );
  }
  const { hostNamedAs } = owner;
  const closed = hostNamedAs
    ? await findWindowOutsideHours(tx, expertProfileId, windows)
    : null;
  if (closed) {
    throw new BookingRuleError(
      "HOST_OUTSIDE_HOURS",
      publishedHoursSentence(
        `${hostNamedAs}'s`,
        closed.startsAt,
        // The reader is the organisation's manager, so the expert's zone is named.
        {
          zone: resolveViewerZone({ userTimezone: owner.hostTimezone }),
          own: false,
        },
      ),
    );
  }
  await tx.orgAuditLog.create({
    data: {
      organizationId: organization.id,
      actorOrgMembershipId: organization.actorOrgMembershipId,
      category: "CATALOG",
      action: AUDIT_ACTIONS.CATALOG.CATALOG_PLAN_CREATED,
      description: `${kind === "WEBINAR" ? "Webinar" : "Class"} plan "${plan.title}" added to the catalog`,
      // Stored rows spell the expert's key this way.
      details: {
        planId: plan.id,
        kind,
        visibility: "ORG_AND_PUBLIC",
        consultantProfileId: expertProfileId,
      },
    },
  });
}
