import type { OrgRole, Persona } from "@prisma/client";
import { z } from "zod";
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
import {
  stageOrgInvitationEmail,
  stageOrgInvitationNotSent,
} from "@/lib/email";
import {
  ORG_DAILY_LIMIT_REFUSAL,
  ORG_INVITATION_DAILY_EMAILS,
  invitationEntityRef,
  orgInvitationEmailUse,
  readInvitationEmailDelivery,
} from "@/lib/enterprise/invitation-email";
import type { InvitationEmailDelivery } from "@/schemas/organizations";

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
    orgMembershipId: string;
    role: OrgRole;
  };
  /** Absolute origin for the accept link, e.g. https://familiarisenow.com. */
  origin: string;
  /**
   * Over the organisation's daily email limit: `record` issues the invitation
   * and records its email as not sent; `refuse` (a re-send) writes nothing.
   */
  emailLimit: "record" | "refuse";
  /**
   * "Send again": this invitation, read in the transaction. Its role and
   * persona are the stored ones; one accepted, revoked or replaced is refused.
   */
  reissueId?: string;
  /** Issue nothing when the invitation's newest email went out or is on its way. */
  onlyIfUnsent?: boolean;
  /** The import this entry belongs to: posted again under it, the entry is issued once. */
  importId?: string;
}

/** An entry posted again this long after its import began is a new one. */
const IMPORT_REPEAT_MS = 24 * 60 * 60 * 1000;

const issuedDetailsSchema = z.object({ invitationId: z.string() });

/** Invitations issued or sent again expire like a single invite does by default. */
export const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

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

export const INVITATION_EMAIL_LIMIT_MESSAGE =
  "This organization has sent its invitation emails for today. Send again later; until an invitation expires you can copy its link.";

/** A re-send refused by the organisation's daily invitation email limit; nothing was written. */
export class InvitationEmailLimitError extends Error {
  readonly code = "INVITE_EMAIL_DAILY_LIMIT";
  constructor(readonly freesAt: Date | null) {
    super(INVITATION_EMAIL_LIMIT_MESSAGE);
    this.name = "InvitationEmailLimitError";
  }
}

/** Nothing was issued: the person's invitation email for this intent exists already. */
export class InvitationAlreadyIssuedError extends Error {
  constructor(
    readonly invitationId: string,
    readonly delivery: InvitationEmailDelivery,
  ) {
    super("This invitation was already issued.");
    this.name = "InvitationAlreadyIssuedError";
  }
}

export function canCallerAssignRole(
  callerRole: OrgRole,
  targetRole: OrgRole,
): boolean {
  if (callerRole === "OWNER") return true;
  return !GOVERNANCE_INVITE_ROLES.has(targetRole);
}

/** The invitation a re-send names, unless it was accepted, revoked or replaced by a newer one. */
async function readReissued(tx: Tx, orgId: string, id: string) {
  const found = await tx.invitation.findFirst({
    where: {
      id,
      organizationId: orgId,
      status: { in: ["PENDING", "EXPIRED"] },
    },
  });
  const replaced =
    found?.status === "EXPIRED" &&
    (await tx.invitation.findFirst({
      where: { organizationId: orgId, email: found.email, status: "PENDING" },
      select: { id: true },
    }));
  if (!found || replaced) {
    throw new MembershipGuardError(
      "INVITATION_NOT_PENDING",
      "This invitation is no longer open: it was accepted, revoked or replaced by a newer one.",
      409,
    );
  }
  return found;
}

/**
 * Gives an open invitation its new expiry, role and persona; false when its time
 * has run out. The row is locked first, so the database clock is read as the
 * write happens, never before a wait for another writer.
 */
async function refreshOpen(
  tx: Tx,
  id: string,
  next: { role: OrgRole; persona: Persona | null; expiresAt: Date },
): Promise<boolean> {
  await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "id" = ${id}::uuid FOR UPDATE`;
  const refreshed = await tx.$executeRaw`
    UPDATE "Invitation"
    SET "expiresAt" = ${next.expiresAt}, "role" = ${next.role}::"OrgRole",
        "persona" = ${next.persona}::"Persona"
    WHERE "id" = ${id}::uuid AND "status" = 'PENDING'
      AND "expiresAt" > clock_timestamp()`;
  return refreshed === 1;
}

/** Marks an invitation whose time has run out, so its token can never be redeemed again. */
async function closeLapsed(tx: Tx, id: string): Promise<void> {
  const { count } = await tx.invitation.updateMany({
    where: { id, status: { in: ["PENDING", "EXPIRED"] } },
    data: { status: "EXPIRED" },
  });
  if (count !== 1) {
    throw new Error("The expired invitation changed while it was replaced");
  }
}

/** Which link a re-send carried, for the audit trail; nothing for a first invitation. */
function linkNote(resent: boolean, lapsed: boolean): string {
  if (!resent) return "";
  return lapsed
    ? " with a new link; the expired one stays dead"
    : " with the same link";
}

/** Stops an entry of an import this organisation already issued; the audit row carries the import's id. */
async function refuseRepeatedImport(
  tx: Tx,
  orgId: string,
  email: string,
  importId: string,
): Promise<void> {
  const issued = await tx.orgAuditLog.findFirst({
    where: {
      organizationId: orgId,
      category: "MEMBER",
      createdAt: { gte: new Date(Date.now() - IMPORT_REPEAT_MS) },
      AND: [
        { details: { path: ["importId"], equals: importId } },
        { details: { path: ["email"], equals: email } },
      ],
    },
    select: { details: true },
  });
  if (!issued) return;
  const { invitationId } = issuedDetailsSchema.parse(issued.details);
  await refuseIssued(tx, invitationId, () => true);
}

/** Throws {@link InvitationAlreadyIssuedError} when `counts` holds for the newest email. */
async function refuseIssued(
  tx: Tx,
  invitationId: string,
  counts: (delivery: InvitationEmailDelivery) => boolean,
): Promise<void> {
  const delivery =
    (await readInvitationEmailDelivery(tx, [invitationId])).get(invitationId) ??
    "not_sent";
  if (counts(delivery)) {
    throw new InvitationAlreadyIssuedError(invitationId, delivery);
  }
}

/**
 * Creates the invitation, or refreshes the pending one for the same email,
 * and stages its bell and email in the same transaction. One whose time has
 * run out is closed as EXPIRED and replaced by a new row with its own token
 * (`newLink`), so its old link stays dead. Refuses a person who is already a
 * member. A REMOVED member (or a legacy PENDING import row) may
 * be invited back, and accepting reactivates their row. An ERASED member
 * cannot be invited again. Over the organisation's daily invitation email
 * limit the email is recorded not sent, or the call refused (`emailLimit`).
 * A re-send (`reissueId`) of a revoked invitation is refused.
 */
export async function issueInvitation(tx: Tx, input: IssueInvitationInput) {
  const { orgId, email, expiresAt, inviter } = input;
  if (input.importId) {
    await refuseRepeatedImport(tx, orgId, email, input.importId);
  }
  const reissued = input.reissueId
    ? await readReissued(tx, orgId, input.reissueId)
    : null;
  if (reissued && input.onlyIfUnsent) {
    await refuseIssued(tx, reissued.id, (d) => d === "sent" || d === "sending");
  }
  const { role, persona } = reissued ?? input;
  const actor = {
    kind: "member" as const,
    orgMembershipId: inviter.orgMembershipId,
    role: inviter.role,
  };
  // #1851 decision 6 — only an OWNER invites an OWNER, MAINTAINER or
  // BILLING_ADMIN; the accept route trusts the stored role.
  if (!canCallerAssignRole(inviter.role, role)) {
    throw new InvitationRoleEscalationError();
  }
  assertActorMayManage(actor, role, role);

  const member = await tx.orgMembership.findFirst({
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

  const existing =
    reissued ??
    (await tx.invitation.findFirst({
      where: { organizationId: orgId, email, status: "PENDING" },
    }));
  if (existing) {
    if (!canCallerAssignRole(inviter.role, existing.role)) {
      throw new InvitationRoleEscalationError();
    }
    assertActorMayManage(actor, existing.role, role);
  }

  // An unverified org onboards a small founding team and is capped until a
  // domain is verified. A pending invitation is already counted.
  if (existing?.status !== "PENDING" && !(await hasVerifiedDomain(tx, orgId))) {
    const [activeMembers, pendingInvites] = await Promise.all([
      tx.orgMembership.count({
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

  const use = await orgInvitationEmailUse(tx, orgId, new Date());
  const overLimit = use.used >= ORG_INVITATION_DAILY_EMAILS;
  if (overLimit && input.emailLimit === "refuse") {
    throw new InvitationEmailLimitError(use.freesAt);
  }

  const kept =
    existing !== null &&
    (await refreshOpen(tx, existing.id, { role, persona, expiresAt }));
  const lapsed = existing !== null && !kept;
  if (lapsed) await closeLapsed(tx, existing.id);
  const newLink = !kept;
  const record = kept
    ? await tx.invitation.findUniqueOrThrow({ where: { id: existing.id } })
    : await tx.invitation.create({
        data: {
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
      actorOrgMembershipId: inviter.orgMembershipId,
      category: "MEMBER",
      action: existing
        ? AUDIT_ACTIONS.MEMBER.INVITE_RESENT
        : AUDIT_ACTIONS.MEMBER.INVITE_SENT,
      description: `${existing ? "Re-sent" : "Sent"} invite to ${email} as ${memberRoleLabel(role, persona)}${linkNote(existing !== null, lapsed)}`,
      details: {
        invitationId: record.id,
        email,
        role,
        persona,
        expiresAt: expiresAt.toISOString(),
        newLink,
        ...(lapsed ? { replacesInvitationId: existing.id } : {}),
        ...(input.importId ? { importId: input.importId } : {}),
      },
    },
  });

  // The bell rings the invitee's own account when one exists; the email goes
  // to the address either way. The link carries the invitation's token, which
  // the accept route redeems.
  const invite = {
    inviterName: inviter.name,
    orgName: input.orgName,
    role: memberRoleLabel(role, persona),
    inviteUrl: `${input.origin}/organizations/invite/${record.token}`,
    expiresAt: expiresAt.toISOString(),
  };
  const account = await tx.user.findUnique({
    where: { email },
    select: { id: true },
  });
  const stagedBells = await notifyOrgInviteSent(account?.id ?? null, invite, {
    tx,
  });
  const entityRef = invitationEntityRef(record.id);
  if (overLimit) {
    await stageOrgInvitationNotSent(
      { email, orgName: input.orgName },
      { tx, entityRef, lastError: ORG_DAILY_LIMIT_REFUSAL },
    );
  }
  const stagedEmail = overLimit
    ? null
    : await stageOrgInvitationEmail({ email, ...invite }, { tx, entityRef });

  return {
    invitation: record,
    wasExisting: !newLink,
    /** The email carries a link of its own; false when it repeats the link sent before. */
    newLink,
    stagedBells,
    stagedEmail,
    emailLimit: overLimit ? { freesAt: use.freesAt } : null,
  };
}
