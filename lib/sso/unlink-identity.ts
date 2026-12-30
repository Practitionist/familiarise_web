/** Removes a stale organisation sign-in from an account: docs/authentication/sso.md. */
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import type { EndedSessions } from "@/lib/auth/session-access-log";
import { revokeAllUserSessions } from "@/lib/auth/session-revoke";
import { stageSecurityEvent } from "@/lib/auth/stage-security-event";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import type { Tx } from "@/lib/prisma";
import { CASE_OPEN_WHERE } from "@/lib/support/inbox-query";

export interface UnlinkedIdentity {
  organizationId: string;
  caseId: string;
  ended: EndedSessions[];
  notices: StagedNotificationBundle;
}

/**
 * Deletes the person's one identity at `providerId`, so the identity their next sign-in there
 * brings can link. The support case must be open and written by an active owner of the provider's organisation.
 */
export async function unlinkSsoIdentity(
  tx: Tx,
  input: { userId: string; providerId: string; caseReference: string },
): Promise<UnlinkedIdentity> {
  const { userId, providerId, caseReference } = input;
  // Held until the commit, so no sign-in, role change or erasure of the account runs beside this.
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
  const user = await tx.user.findFirst({
    where: { id: userId, erasedAt: null },
    select: { role: true },
  });
  if (!user) throw new OpsRefusal("USER_NOT_FOUND", "No such person.", 404);
  if (isBackofficeRole(user.role)) {
    throw new OpsRefusal(
      "STAFF_ACCOUNT",
      "Staff accounts have no organisation sign-in to remove.",
      403,
    );
  }

  const provider = await tx.ssoProvider.findUnique({
    where: { providerId },
    select: { organizationId: true },
  });
  const organizationId = provider?.organizationId;
  if (!organizationId) {
    throw new OpsRefusal(
      "SSO_PROVIDER_NOT_FOUND",
      "No organisation has this sign-in any more.",
      404,
    );
  }
  const anOwner = {
    orgMemberships: {
      some: { organizationId, role: "OWNER", status: "ACTIVE" },
    },
  } as const;
  const askedBy = await tx.supportCase.findFirst({
    where: {
      referenceNumber: caseReference,
      ...CASE_OPEN_WHERE,
      submitter: anOwner,
      // A case staff file for a customer names them as its submitter, but its first message is not theirs.
      messages: { some: { seq: 1, sender: "USER", authorUser: anOwner } },
    },
    select: { id: true },
  });
  if (!askedBy) {
    throw new OpsRefusal(
      "OWNER_REQUEST_REQUIRED",
      "That is not an open support case from an owner of this organisation. Ask an owner to open one from their own account.",
    );
  }

  const removed = await tx.account.deleteMany({
    where: { userId, providerId },
  });
  if (removed.count === 0) {
    throw new OpsRefusal(
      "SSO_IDENTITY_NOT_LINKED",
      "This account is not connected to that organisation's sign-in.",
    );
  }
  const membership = await tx.orgMembership.findFirst({
    where: { userId, organizationId },
    select: { id: true },
  });
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      category: "SETTINGS",
      action: AUDIT_ACTIONS.SETTINGS.SSO_IDENTITY_UNLINKED,
      targetOrgMembershipId: membership?.id ?? null,
      description:
        "Familiarise support removed a person's old company sign-in at an owner's request",
      details: { providerId, supportCaseId: askedBy.id },
    },
  });
  const { ended } = await revokeAllUserSessions(tx, userId);
  const notices = await stageSecurityEvent(tx, userId, {
    kind: "sso-identity-unlinked",
  });
  return { organizationId, caseId: askedBy.id, ended, notices };
}
