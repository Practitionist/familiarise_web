/**
 * POST /api/organizations/invitations/accept
 *
 * Accepts a pending `Invitation` by id and creates the typed `OrgMembership`
 * row in the same transaction.
 *
 * Token race: two concurrent accepts from the same email could both pass
 * the pre-check. `updateMany WHERE status = pending` gives us an atomic
 * claim — only the first caller transitions the invitation to accepted,
 * the second sees count=0 and reports 409.
 */

import { NextResponse, type NextRequest } from "next/server";
import {
  InvitationAcceptBodySchema,
  type InvitationRefusalCode,
} from "@/schemas/organizations";
import { Prisma } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { checkConsent, ensureConsentPurposes } from "@/lib/compliance/dpdp";
import { PURPOSE_CODES, SIGNUP_PURPOSES } from "@/lib/compliance/purpose-codes";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { memberRoleLabel } from "@/lib/labels/org-labels";
import { isOnboardingBlocked } from "@/lib/enterprise/org-status";
import { transitionMembership } from "@/lib/enterprise/transitions";
import {
  applyMembershipPersonaEffects,
  type PersonaEffectResult,
  recomputeExpertIsIndependent,
} from "@/lib/api/organizations/membership-transitions";
import { notifyOrgInviteAccepted } from "@/lib/novu/org-workflows";
import { notifyAccountSecurityNotice } from "@/lib/novu/service";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { attemptOnboardingEmail, stageOrgWelcomeEmail } from "@/lib/email";
import {
  ONBOARDING_EMAIL_TYPES,
  stageOrgInviteAcceptedOperatorEmail,
} from "@/lib/email/senders/onboarding";
import {
  attemptStaged,
  type StagedRecipientEmail as StagedEmail,
} from "@/lib/email/send-to-recipients";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import { scheduleAfter } from "@/lib/api/after-safe";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { lockUnerasedUserTx } from "@/lib/compliance/erasure/live-owner";

const NOT_ADDRESSED_TO_YOU = "This invitation is not addressed to you";

function refuse(
  status: number,
  code: InvitationRefusalCode,
  error: string,
  organization?: { id: string; name: string },
) {
  return NextResponse.json(
    { error, code, ...(organization && { organization }) },
    { status },
  );
}

/** A refusal raised inside the accept transaction, which rolls it back. */
function refusal(
  httpStatus: number,
  code: InvitationRefusalCode,
  message: string,
) {
  return Object.assign(new Error(message), { httpStatus, code });
}

export async function POST(req: NextRequest) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;

  const raw = await req.json().catch(() => null);
  const parsed = InvitationAcceptBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { token, grantConsent } = parsed.data;

  // Verify the invitation against the authenticated user's email before
  // doing anything mutative. Preventing accept-by-id-guessing means a
  // stolen URL from a user's inbox still can't be redeemed by someone
  // else's account.
  const invitation = await prisma.invitation.findUnique({
    where: { token },
    select: {
      id: true,
      token: true,
      organizationId: true,
      email: true,
      role: true,
      persona: true,
      status: true,
      expiresAt: true,
    },
  });
  if (!invitation) {
    return refuse(404, "INVITATION_NOT_FOUND", "Invitation not found");
  }
  // Closure-friendly non-null alias. TS doesn't carry the
  // null-narrowed flow type into the inner `runAcceptTx` function
  // declaration below; binding to a fresh const preserves the
  // narrowed type for closure reads.
  const inv = invitation;
  const userId = auth.session.user.id;
  // Nothing about the organisation is said until the caller is the invitee.
  if (inv.email.toLowerCase() !== auth.session.user.email.toLowerCase()) {
    return refuse(403, "INVITATION_NOT_FOR_YOU", NOT_ADDRESSED_TO_YOU);
  }
  if (auth.session.user.emailVerified !== true) {
    return refuse(403, "INVITATION_EMAIL_UNVERIFIED", NOT_ADDRESSED_TO_YOU);
  }
  if (inv.status === "ACCEPTED" || inv.status === "CANCELED") {
    return refuseClosed(inv.status);
  }
  if (inv.status === "EXPIRED" || inv.expiresAt.getTime() <= Date.now()) {
    return refuse(410, "INVITATION_EXPIRED", "Invitation has expired");
  }

  // Accept never onboards anyone: a new account completes the gate (DOB 18+
  // and consent) first and comes back here, for every role.
  if (auth.session.user.onboardingCompleted !== true) {
    return NextResponse.json(
      {
        error: "Finish setting up your account to join this organization.",
        code: "ONBOARDING_REQUIRED",
        gateHref: `/onboarding/gate?callbackUrl=${encodeURIComponent(
          `/organizations/invite/${inv.token}`,
        )}`,
      },
      { status: 403 },
    );
  }

  const normalizedRole = inv.role;
  const persona = inv.persona;
  const joinLabel = memberRoleLabel(normalizedRole, persona);

  // Same closure-friendly aliasing as `inv` above, for the staging inside runAcceptTx.
  const accepteeEmail = auth.session.user.email;
  const accepteeName = auth.session.user.name ?? accepteeEmail;

  // #701 — DPDP: the invitee must hold live core-processing consent before we
  // provision membership (which processes their PII on the org's behalf).
  // #1854 — an SSO-created account (or a withdrawal) has none; the accept
  // page shows the sign-up consent inline and re-posts with grantConsent,
  // which stamps the sign-up rows in the accept transaction.
  const needsConsent = !(await checkConsent({
    userId,
    purposeCode: PURPOSE_CODES.PRIMARY_PROCESSING,
  }));
  if (needsConsent && !grantConsent) {
    return NextResponse.json(
      {
        error: "Agree to how we process your data to join this organization.",
        code: "CONSENT_REQUIRED",
      },
      { status: 403 },
    );
  }

  // ENT-5: A second concurrent accept for the same (user, org) pair can
  // race past the in-tx existence check and hit P2002 on OrgMembership's
  // (userId, organizationId) unique. Retry once: the second attempt will
  // see the row created by the winner and fall into the alreadyMember
  // idempotent branch. Bound the retry to keep this from masking real
  // bugs.
  const MAX_ATTEMPTS = 2;
  let lastErr: unknown;
  let result: Awaited<ReturnType<typeof runAcceptTx>> | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      result = await runAcceptTx();
      lastErr = undefined;
      break;
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002" &&
        attempt < MAX_ATTEMPTS
      ) {
        lastErr = err;
        continue;
      }
      lastErr = err;
      break;
    }
  }
  if (!result) {
    if (lastErr instanceof Error && "httpStatus" in lastErr) {
      const status =
        typeof lastErr.httpStatus === "number" ? lastErr.httpStatus : 500;
      const code = "code" in lastErr ? lastErr.code : undefined;
      return NextResponse.json({ error: lastErr.message, code }, { status });
    }
    throw lastErr ?? new Error("Invitation accept failed for unknown reason");
  }

  // The roster bell and the joiner's welcome were staged inside the accept
  // transaction (skipped when the accept was idempotent — nothing
  // newsworthy happened); only the vendor attempts run after the response.
  if (!result.alreadyMember) {
    const { stagedBells, stagedWelcome, stagedOperatorEmails } = result;
    await scheduleAfter(async () => {
      for (const row of stagedBells) await attemptTrigger(row);
      if (stagedWelcome) await attemptOnboardingEmail(stagedWelcome);
      if (stagedOperatorEmails.length > 0) {
        await attemptStaged(
          stagedOperatorEmails,
          ONBOARDING_EMAIL_TYPES.ORG_INVITE_ACCEPTED_OPERATOR,
          EMAIL_BUDGET_MS.REQUEST,
        );
      }
    }, "org.invitation.accept.post-commit");
  }

  // Client contract (app/organizations/invite/[token]/page.tsx): expects
  //   { organization: { id, name }, role?: string, alreadyMember?: boolean }
  // so it can redirect to /dashboard/organization/:id/home after accept.
  // Returning a bare `{ membership }` silently broke the redirect.
  return NextResponse.json(
    {
      organization: result.organization,
      role: result.membership.role,
      persona: result.membership.persona,
      alreadyMember: result.alreadyMember,
      membership: result.membership,
    },
    { status: result.alreadyMember ? 200 : 201 },
  );

  /** An invitation already used or taken back, told to its own invitee. */
  async function refuseClosed(status: "ACCEPTED" | "CANCELED") {
    const membership = await prisma.orgMembership.findUnique({
      where: {
        userId_organizationId: {
          userId,
          organizationId: inv.organizationId,
        },
      },
      select: { status: true },
    });
    const organization =
      (await prisma.organization.findUnique({
        where: { id: inv.organizationId },
        select: { id: true, name: true },
      })) ?? undefined;
    if (membership?.status === "ACTIVE") {
      return refuse(409, "ALREADY_MEMBER", "Already a member", organization);
    }
    return refuse(
      409,
      status === "CANCELED"
        ? "INVITATION_CANCELLED"
        : "INVITATION_ALREADY_ACCEPTED",
      "Invitation is no longer pending",
      organization,
    );
  }

  async function runAcceptTx() {
    return prisma.$transaction(async (tx) => {
      // The session was checked before this transaction; an account erased since holds no address to match.
      if (!(await lockUnerasedUserTx(tx, userId, "key"))) {
        throw refusal(403, "INVITATION_NOT_FOR_YOU", NOT_ADDRESSED_TO_YOU);
      }
      // Atomic claim: the first concurrent accept wins, and a link that ran
      // out or was replaced since the read above is refused.
      const claim = await tx.invitation.updateMany({
        where: {
          id: inv.id,
          status: "PENDING",
          expiresAt: { gt: new Date() },
        },
        data: { status: "ACCEPTED", userId },
      });
      if (claim.count === 0) {
        throw refusal(
          409,
          "INVITATION_ALREADY_ACCEPTED",
          "Invitation is no longer pending",
        );
      }
      // #1854 — consent commits with the join or rolls back with it.
      if (needsConsent) {
        await ensureConsentPurposes(tx, userId, SIGNUP_PURPOSES);
      }

      // Re-fetch org status inside the tx so a SUSPENDED/DEACTIVATED org
      // can't be onboarded into via a stale invite link. The pre-check
      // outside the tx is not enough — an admin could suspend the org
      // mid-flight between the email click and the POST.
      const org = await tx.organization.findUnique({
        where: { id: inv.organizationId },
        select: {
          id: true,
          name: true,
          status: true,
          canSponsor: true,
          canHost: true,
        },
      });
      if (!org) {
        throw refusal(404, "ORG_NOT_FOUND", "Organization no longer exists");
      }
      if (isOnboardingBlocked(org.status)) {
        throw refusal(
          403,
          "ORG_NOT_ACCEPTING",
          `Organization is ${org.status.toLowerCase()}; cannot accept new members`,
        );
      }
      if (persona === "EXPERT" && org.canHost === false) {
        throw refusal(
          403,
          "ORG_NOT_ACCEPTING",
          "Organization cannot host experts (canHost is false)",
        );
      }
      if (persona === "LEARNER" && org.canSponsor === false) {
        throw refusal(
          403,
          "ORG_NOT_ACCEPTING",
          "Organization cannot sponsor learners (canSponsor is false)",
        );
      }

      // The user may already hold an OrgMembership here from SSO JIT.
      // A live row makes the accept idempotent, so the button is safe to
      // click twice. A REMOVED row, or a PENDING row from a pre-#1846 bulk
      // import, is what an invitation brings back: accepting is the only
      // door into ACTIVE for it (#1846 bucket C). An ERASED tombstone never
      // comes back.
      const existing = await tx.orgMembership.findUnique({
        where: {
          userId_organizationId: {
            userId,
            organizationId: inv.organizationId,
          },
        },
      });
      if (existing?.status === "ERASED") {
        throw refusal(
          409,
          "MEMBERSHIP_ERASED",
          "This membership was erased and cannot be restored.",
        );
      }
      const rejoining =
        existing?.status === "REMOVED" || existing?.status === "PENDING";
      if (existing && !rejoining) {
        return {
          membership: existing,
          organization: org,
          alreadyMember: true,
          stagedBells: [] as StagedTrigger[],
          stagedWelcome: null,
          stagedOperatorEmails: [] as StagedEmail[],
        };
      }

      // #729 §AC4/AC5 + #819 — who-is-acting identity rule. Accepting an
      // invitation is the USER'S OWN consenting action, so the lightweight
      // LearnerProfile may be lazy-created here (a sanctioned creation
      // point; see lib/profiles/ensure-learner-profile.ts). EXPERT stays strict: a
      // expert identity carries domain/rates/verification/payout
      // prerequisites that no invite click can substitute for. SSO JIT keeps
      // its own lazy path; there is no admin direct-add any more (#1846).
      if (persona === "EXPERT") {
        const existingExpert = await tx.expertProfile.findUnique({
          where: { userId },
          select: { id: true },
        });
        if (!existingExpert) {
          // Deliberately strict (not a lazy placeholder): an expert identity
          // carries domain/rates/verification/payout prerequisites no invite
          // click can substitute for. Emits the NOT_AN_EXPERT code (not
          // free-form copy) so lib/labels/org-errors.ts humanizes it; the
          // invite page links the (already onboarded) user to add mode.
          throw refusal(400, "NOT_AN_EXPERT", "NOT_AN_EXPERT");
        }
      }

      // The profile link and payoutRecipient default come from the persona
      // (lib/api/organizations/membership-transitions.ts): LEARNER lazy-creates
      // the learner profile; no persona leaves both links null. The EXPERT
      // pre-check above means the helper never lazy-creates an expert profile
      // from this surface. See
      // docs/enterprise/00-foundations/04-roles-and-permissions.md.
      const personaEffects = await applyMembershipPersonaEffects(tx, {
        userId,
        persona,
      });

      const roleData = { role: normalizedRole, ...personaEffects };
      const created = rejoining
        ? await rejoin(tx, existing.id, roleData)
        : await createMembership(tx, roleData);

      await tx.orgAuditLog.create({
        data: {
          organizationId: inv.organizationId,
          actorOrgMembershipId: created.id,
          targetOrgMembershipId: created.id,
          category: "MEMBER",
          action: AUDIT_ACTIONS.MEMBER.INVITE_ACCEPTED,
          description: `Accepted the invitation to join as ${joinLabel}`,
          details: {
            invitationId: inv.id,
            role: normalizedRole,
            persona,
            ...(rejoining && { rejoinedFrom: existing.status }),
          },
        },
      });

      await dispatchWebhookEvent({
        prisma: tx,
        organizationId: inv.organizationId,
        eventType: "member.added",
        payload: {
          orgMembershipId: created.id,
          userId,
          role: normalizedRole,
          persona,
          source: "INVITATION",
          invitationId: inv.id,
        },
      });

      // Staged HERE so the roster bell and the joiner's welcome commit with
      // the membership or roll back with it (review round 2 on #1700); the
      // roster is read through `tx` too. Attempted in after() by the caller.
      const origin = new URL(req.url).origin;
      const rosterBells =
        (await notifyOrgInviteAccepted(
          inv.organizationId,
          {
            accepteeName,
            accepteeEmail,
            orgName: org.name,
            role: joinLabel,
            dashboardUrl: `${origin}/dashboard/organization/${inv.organizationId}/members`,
          },
          { tx },
        )) ?? [];
      const welcomeBellResults =
        (await notifyAccountSecurityNotice(
          userId,
          {
            kind: "WELCOME",
            message: `You joined ${org.name} as ${joinLabel}.`,
            dashboardUrl: `${origin}/dashboard/organization/${inv.organizationId}/home`,
          },
          { tx },
        )) ?? [];
      const joinerBells = welcomeBellResults.flatMap((r) =>
        r.success && r.staged ? [r.staged] : [],
      );
      const stagedWelcome = await stageOrgWelcomeEmail(
        {
          userId,
          orgMembershipId: created.id,
          orgName: org.name,
          role: joinLabel,
          dashboardUrl: `${origin}/dashboard/organization/${inv.organizationId}/home`,
        },
        tx,
      );
      const operatorRows = tx.orgMembership?.findMany
        ? await tx.orgMembership.findMany({
            where: {
              organizationId: inv.organizationId,
              status: "ACTIVE",
              role: { in: ["OWNER", "MAINTAINER"] },
              userId: { not: userId },
            },
            select: { userId: true },
          })
        : [];
      const stagedOperatorEmails = await stageOrgInviteAcceptedOperatorEmail(
        tx,
        {
          recipientUserIds: operatorRows.map((r) => r.userId),
          orgMembershipId: created.id,
          orgName: org.name,
          role: joinLabel,
          memberName: accepteeName,
          dashboardUrl: `${origin}/dashboard/organization/${inv.organizationId}/members`,
        },
      );

      return {
        membership: created,
        organization: org,
        alreadyMember: false,
        stagedBells: [...rosterBells, ...joinerBells],
        stagedWelcome,
        stagedOperatorEmails,
      };
    });
  }

  type RoleData = { role: typeof normalizedRole } & PersonaEffectResult;

  /** A first-time joiner. */
  async function createMembership(tx: Tx, roleData: RoleData) {
    return tx.orgMembership.create({
      data: {
        userId,
        organizationId: inv.organizationId,
        status: "ACTIVE",
        ...roleData,
      },
    });
  }

  /**
   * A removed member invited back (or a legacy PENDING import row) keeps the
   * same OrgMembership row, so ProgramAssignment and audit FKs stay intact. The
   * invitation's role and persona apply: "remove, then re-invite with the new
   * persona" is exactly how a learner becomes an expert. The CAS refuses a row that
   * changed underneath (for example an erasure landing first).
   */
  async function rejoin(tx: Tx, orgMembershipId: string, roleData: RoleData) {
    await transitionMembership(tx, {
      where: { id: orgMembershipId, organizationId: inv.organizationId },
      to: "ACTIVE",
      data: roleData,
    });
    const rejoined = await tx.orgMembership.findUniqueOrThrow({
      where: { id: orgMembershipId },
    });
    if (rejoined.persona === "EXPERT" && rejoined.expertProfileId) {
      await recomputeExpertIsIndependent(tx, rejoined.expertProfileId);
    }
    return rejoined;
  }
}
