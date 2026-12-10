import crypto from "node:crypto";
import type { OrgRole, Persona } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { memberRoleLabel } from "@/lib/labels/org-labels";
import {
  DomainVerificationRequiredError,
  UNVERIFIED_ORG_SEAT_CAP,
  hasVerifiedDomain,
} from "@/lib/enterprise/governance";
import {
  assertActorMayManage,
  MembershipGuardError,
} from "@/lib/enterprise/membership-guards";
import { notifyOrgInviteSent } from "@/lib/novu/org-workflows";
import { stageOrgInvitationEmail } from "@/lib/email";

/**
 * #1846 bucket C rule 3 — joining is invite + accept only. "Add people" and
 * bulk import both land here, so every human-initiated add is an Invitation
 * the person accepts (with the DPDP consent check at accept), never a
 * membership an operator switches on. SSO JIT stays automatic.
 *
 * Runs inside the caller's Serializable transaction: the unverified-org seat
 * cap is a count-then-insert, and the pending-invite dedupe is a
 * read-then-write that the partial unique index on (organizationId,
 * lower(email)) WHERE status='PENDING' backstops.
 */

export interface IssueInvitationInput {
  orgId: string;
  orgName: string;
  /** Already trimmed and lowercased. */
  email: string;
  role: OrgRole;
  /** Required with MEMBER; the capability gate has already run. */
  persona: Persona | null;
  expiresAt: Date;
  inviter: {
    userId: string;
    name: string;
    membershipId: string;
    role: OrgRole;
  };
  /** Absolute origin for the accept link, e.g. https://familiarisenow.com. */
  origin: string;
}

const GOVERNANCE_INVITE_ROLES: ReadonlySet<OrgRole> = new Set([
  "OWNER",
  "MAINTAINER",
  "BILLING_ADMIN",
]);

export class InvitationRoleEscalationError extends MembershipGuardError {
  constructor(
    message = "Only an Owner can grant or remove the Owner, Maintainer or Billing admin role.",
  ) {
    super("ROLE_REQUIRES_OWNER", message, 403);
    this.name = "InvitationRoleEscalationError";
  }
}

export function canCallerAssignRole(
  callerRole: OrgRole,
  targetRole: OrgRole,
): boolean {
  if (callerRole === "OWNER") return true;
  return !GOVERNANCE_INVITE_ROLES.has(targetRole);
}

/**
 * Creates the invitation, or refreshes the pending one for the same email,
 * and stages its bell and email in the same transaction. Refuses a person who
 * is already a member. A REMOVED member (or a legacy PENDING import row) may
 * be invited back, and accepting reactivates their row. An ERASED member
 * cannot be invited again.
 */
export async function issueInvitation(tx: Tx, input: IssueInvitationInput) {
  const { orgId, email, role, persona, expiresAt, inviter } = input;
  const actor = {
    kind: "member" as const,
    membershipId: inviter.membershipId,
    role: inviter.role,
  };
  // #1851 decision 6 — only an OWNER invites an OWNER, MAINTAINER or
  // BILLING_ADMIN; the accept route trusts the stored role.
  if (!canCallerAssignRole(inviter.role, role)) {
    throw new InvitationRoleEscalationError();
  }
  assertActorMayManage(actor, role, role);

  const member = await tx.membership.findFirst({
    where: { organizationId: orgId, user: { email } },
    select: { status: true },
  });
  // REMOVED and a legacy PENDING import row are exactly what an invitation
  // brings back (accepting reactivates the row); a live member is not.
  if (member?.status === "ERASED") {
    throw new MembershipGuardError(
      "MEMBER_ERASED",
      "This person erased their data and cannot be invited again.",
      409,
    );
  }
  if (member && member.status !== "REMOVED" && member.status !== "PENDING") {
    throw new MembershipGuardError(
      "ALREADY_MEMBER",
      "This person is already a member of this organization.",
      409,
    );
  }

  const existing = await tx.invitation.findFirst({
    where: { organizationId: orgId, email, status: "PENDING" },
  });
  if (existing) {
    if (!canCallerAssignRole(inviter.role, existing.role)) {
      throw new InvitationRoleEscalationError();
    }
    assertActorMayManage(actor, existing.role, role);
  }

  // PR-1d / #675: an unverified org onboards a small founding team and is
  // capped until a domain is verified. A re-invite is already counted.
  if (!existing && !(await hasVerifiedDomain(tx, orgId))) {
    const [activeMembers, pendingInvites] = await Promise.all([
      tx.membership.count({
        where: { organizationId: orgId, status: "ACTIVE" },
      }),
      tx.invitation.count({
        where: { organizationId: orgId, status: "PENDING" },
      }),
    ]);
    if (activeMembers + pendingInvites >= UNVERIFIED_ORG_SEAT_CAP) {
      throw new DomainVerificationRequiredError("BULK_SEATS");
    }
  }

  const record = existing
    ? await tx.invitation.update({
        where: { id: existing.id },
        data: { role, persona, expiresAt },
      })
    : await tx.invitation.create({
        data: {
          // Random v4, not newId(): the invitation id is the accept link's bearer token.
          id: crypto.randomUUID(),
          organizationId: orgId,
          email,
          role,
          persona,
          status: "PENDING",
          expiresAt,
          inviterId: inviter.userId,
        },
      });

  await tx.orgAuditLog.create({
    data: {
      organizationId: orgId,
      actorMembershipId: inviter.membershipId,
      category: "MEMBER",
      action: existing
        ? AUDIT_ACTIONS.MEMBER.INVITE_RESENT
        : AUDIT_ACTIONS.MEMBER.INVITE_SENT,
      description: `${existing ? "Re-sent" : "Sent"} invite to ${email} as ${memberRoleLabel(role, persona)}`,
      details: { email, role, persona, expiresAt: expiresAt.toISOString() },
    },
  });

  // The bell reaches an invitee who already has an account; the email
  // reaches one who does not (#1653). The link carries the invitation id,
  // which is the token the accept route redeems.
  const invite = {
    inviterName: inviter.name,
    orgName: input.orgName,
    role: memberRoleLabel(role, persona),
    inviteUrl: `${input.origin}/organizations/invite/${record.id}`,
    expiresAt: expiresAt.toISOString(),
  };
  const stagedBells = await notifyOrgInviteSent(email, invite, { tx });
  const stagedEmail = await stageOrgInvitationEmail(
    { email, ...invite },
    { tx, entityRef: `orgInvite:${record.id}` },
  );

  return {
    invitation: record,
    wasExisting: existing !== null,
    stagedBells,
    stagedEmail,
  };
}
