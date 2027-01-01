/**
 * Just-in-time org membership for SSO sign-ins, called from the sso()
 * plugin's `provisionUser` on every login before the cookie is set. Any
 * existing row (REMOVED and SUSPENDED included) is left alone, so the IdP never
 * undoes an admin's removal. A pending invitation for the email supplies the
 * role and persona and is marked accepted in the same transaction; otherwise
 * the member joins as MEMBER with the org's default persona. Either way the
 * person is told by bell and email that they joined and where to leave. An account erased
 * since the callback found it, member or not, is refused with an APIError,
 * which fails the callback before the cookie is set.
 */

import { Prisma, type OrgRole, type Persona } from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  applyMembershipPersonaEffects,
  recomputeExpertIsIndependent,
} from "@/lib/api/organizations/membership-transitions";
import { accountGoneError } from "@/lib/auth/refuse-erased-session";
import { lockUnerasedUserTx } from "@/lib/compliance/erasure/live-owner";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { UNVERIFIED_ORG_SEAT_CAP } from "@/lib/enterprise/governance";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { memberRoleLabel } from "@/lib/labels/org-labels";

export type SsoJitInput = {
  userId: string;
  email: string;
  providerId: string;
  /** `SsoProvider.organizationId` of the provider the user signed in with. */
  organizationId: string | null | undefined;
};

export type SsoJitSkipReason =
  | "PROVIDER_WITHOUT_ORGANIZATION"
  | "ORGANIZATION_NOT_FOUND"
  | "ORGANIZATION_INACTIVE"
  | "MEMBERSHIP_NOT_ACTIVE"
  | "ROLE_NOT_SUPPORTED"
  | "SEAT_CAP_REACHED";

class JitRoleNotSupported extends Error {}

export type SsoJitOutcome =
  | { kind: "joined"; organizationId: string; role: OrgRole }
  | { kind: "already_member"; organizationId: string }
  | { kind: "skipped"; reason: SsoJitSkipReason };

const DEFAULT_JIT_PERSONA: Persona = "LEARNER";

export async function provisionSsoMembership(
  input: SsoJitInput,
): Promise<SsoJitOutcome> {
  const { userId, providerId, organizationId } = input;

  if (!organizationId) {
    await recordSystemEvent({
      category: "SSO",
      severity: "WARN",
      message: `JIT auto-join skipped: SSO provider ${providerId} has no organization`,
      context: { userId, providerId },
    });
    return { kind: "skipped", reason: "PROVIDER_WITHOUT_ORGANIZATION" };
  }

  const existing = await prisma.orgMembership.findUnique({
    where: { userId_organizationId: { userId, organizationId } },
    select: { id: true, status: true },
  });
  // A removed or suspended member rejoins through the invitation flow, which
  // owns the lifecycle rules; SSO never reactivates a membership.
  if (existing?.status === "ACTIVE") {
    return { kind: "already_member", organizationId };
  }
  if (existing?.status === "ERASED") throw accountGoneError();
  if (existing) return { kind: "skipped", reason: "MEMBERSHIP_NOT_ACTIVE" };

  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      name: true,
      status: true,
      canSponsor: true,
      canHost: true,
      ssoSettings: { select: { defaultPersonaForAutoJoin: true } },
    },
  });
  if (!org) {
    await recordSystemEvent({
      category: "SSO",
      severity: "WARN",
      message: `JIT auto-join skipped: SSO provider ${providerId} points at missing organization ${organizationId}`,
      context: { userId, providerId, organizationId },
    });
    return { kind: "skipped", reason: "ORGANIZATION_NOT_FOUND" };
  }

  const orgStatus = org.status;
  if (orgStatus === "SUSPENDED" || orgStatus === "DEACTIVATED") {
    await recordSystemEvent({
      organizationId,
      category: "SSO",
      severity: "WARN",
      message: `JIT auto-join skipped: organization is ${orgStatus} and the lifecycle gate refused membership creation for user ${userId}`,
      context: { userId, providerId, organizationStatus: orgStatus },
    });
    return { kind: "skipped", reason: "ORGANIZATION_INACTIVE" };
  }

  const defaultPersona =
    org.ssoSettings?.defaultPersonaForAutoJoin ?? DEFAULT_JIT_PERSONA;
  const email = input.email.toLowerCase();

  // Loaded on a join, so the email templates stay out of every auth route.
  const { stageJoinedNoticesTx } =
    await import("@/lib/enterprise/joined-notice");

  try {
    const joined = await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          if (!(await lockUnerasedUserTx(tx, userId, "key"))) {
            throw accountGoneError();
          }
          if (orgStatus === "PENDING_VERIFICATION") {
            const activeMembers = await tx.orgMembership.count({
              where: { organizationId, status: "ACTIVE" },
            });
            if (activeMembers >= UNVERIFIED_ORG_SEAT_CAP) {
              return "SEAT_CAP_REACHED" as const;
            }
          }

          const invitation = await tx.invitation.findFirst({
            where: {
              organizationId,
              email,
              status: "PENDING",
              expiresAt: { gt: new Date() },
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, role: true, persona: true },
          });
          const claimed = invitation
            ? await tx.invitation.updateMany({
                where: { id: invitation.id, status: "PENDING" },
                data: { status: "ACCEPTED", userId },
              })
            : { count: 0 };
          const fromInvitation = invitation && claimed.count === 1;
          const joinRole: OrgRole = fromInvitation ? invitation.role : "MEMBER";
          const joinPersona: Persona | null = fromInvitation
            ? invitation.persona
            : defaultPersona;
          const invitationId = claimed.count === 1 ? invitation?.id : undefined;
          // Same capability rule as invitation accept.
          if (
            (joinPersona === "EXPERT" && org.canHost === false) ||
            (joinPersona === "LEARNER" && org.canSponsor === false) ||
            (joinRole === "MEMBER" && joinPersona === null)
          ) {
            throw new JitRoleNotSupported();
          }

          // Creates the profile the persona needs in this same transaction.
          const personaEffects = await applyMembershipPersonaEffects(tx, {
            userId,
            persona: joinPersona,
          });
          const created = await tx.orgMembership.create({
            data: {
              userId,
              organizationId,
              role: joinRole,
              status: "ACTIVE",
              ...personaEffects,
            },
          });
          if (joinPersona === "EXPERT" && personaEffects.expertProfileId) {
            await recomputeExpertIsIndependent(
              tx,
              personaEffects.expertProfileId,
            );
          }
          await tx.orgAuditLog.create({
            data: {
              organizationId,
              targetOrgMembershipId: created.id,
              category: "MEMBER",
              action: invitationId
                ? AUDIT_ACTIONS.MEMBER.INVITE_ACCEPTED
                : AUDIT_ACTIONS.MEMBER.MEMBER_ADDED,
              description: invitationId
                ? `Invitation accepted via SSO sign-in (${memberRoleLabel(joinRole, joinPersona)})`
                : `Member joined via SSO auto-join (${memberRoleLabel(joinRole, joinPersona)})`,
              details: {
                userId,
                providerId,
                role: joinRole,
                persona: joinPersona,
                source: "SSO_JIT",
                ...(invitationId && { invitationId }),
              },
            },
          });
          await dispatchWebhookEvent({
            prisma: tx,
            organizationId,
            eventType: "member.added",
            payload: {
              orgMembershipId: created.id,
              userId,
              role: joinRole,
              persona: joinPersona,
              source: "SSO_JIT",
            },
          });
          const notices = await stageJoinedNoticesTx(tx, {
            userId,
            orgMembershipId: created.id,
            organizationId,
            orgName: org.name,
            role: joinRole,
            persona: joinPersona,
            joinedBy: invitationId ?? created.id,
          });
          return { role: joinRole, notices };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );

    if (joined === "SEAT_CAP_REACHED") {
      await recordSystemEvent({
        organizationId,
        category: "SSO",
        severity: "WARN",
        message: `JIT auto-join skipped: organization is ${orgStatus} and the seat/cap gate refused membership creation for user ${userId}`,
        context: { userId, providerId, organizationStatus: orgStatus },
      });
      return { kind: "skipped", reason: "SEAT_CAP_REACHED" };
    }
    await flushNotificationsAfter(
      {
        bells: joined.notices.bells,
        emails: joined.notices.email ? [joined.notices.email] : [],
      },
      "sso:joined",
    );
    return { kind: "joined", organizationId, role: joined.role };
  } catch (err) {
    // The transaction rolled back, so a claimed invitation stays pending.
    if (err instanceof JitRoleNotSupported) {
      await recordSystemEvent({
        organizationId,
        category: "SSO",
        severity: "WARN",
        message: `JIT auto-join skipped: the join role is not supported by this organization's capabilities for user ${userId}`,
        context: { userId, providerId },
      });
      return { kind: "skipped", reason: "ROLE_NOT_SUPPORTED" };
    }
    // A concurrent login won the (userId, organizationId) unique.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return { kind: "already_member", organizationId };
    }
    throw err;
  }
}
