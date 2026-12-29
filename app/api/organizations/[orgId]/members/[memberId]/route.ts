/**
 * GET    /api/organizations/[orgId]/members/[memberId]
 * PATCH  /api/organizations/[orgId]/members/[memberId]
 * DELETE /api/organizations/[orgId]/members/[memberId]
 *
 * `memberId` is a `OrgMembership.id` (not a User id). Operations produce an
 * audit log row in the same transaction as the mutation.
 *
 * Every role and status move goes through the shared membership guard
 * (`lib/enterprise/membership-guards.ts`, #1846 bucket C), and removal, by
 * DELETE or by PATCH `status: REMOVED`, goes through the one removal path in
 * `lib/enterprise/member-removal.ts` (ORG-07).
 */

import * as Sentry from "@sentry/nextjs";
import { markChatDirty } from "@/lib/stream/chat-channel/dirty-mark";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { requireFreshSession } from "@/lib/auth/step-up";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  IllegalTransitionError,
  transitionMembership,
} from "@/lib/enterprise/transitions";
import {
  MembershipGuardError,
  assertActorMayManage,
  assertNotTombstone,
  assertRoleChangeAllowed,
  assertStatusChangeAllowed,
} from "@/lib/enterprise/membership-guards";
import {
  restoreWithdrawnPlans,
  withdrawExpertPlans,
  type WithdrawnPlans,
} from "@/lib/enterprise/expert-plans";
import {
  suspendTeamPlacesInTx,
  takeBackRoomAccess,
  type SuspendedPlace,
} from "@/lib/collaborators/ending";
import { assertHostsNoSessions } from "@/lib/enterprise/hosted-sessions";
import { purgePlanSurfaces } from "@/lib/data/public-cache";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { removeMember } from "@/lib/enterprise/member-removal";
import { revokeOrgManagedUserSessions } from "@/lib/sso/session-sweeps";
import {
  stampSessionEnds,
  type EndedSessions,
} from "@/lib/auth/session-access-log";
import {
  applyMembershipPersonaEffects,
  type PersonaEffectResult,
  auditPayoutRecipientChange,
  recomputeIndependenceAcross,
} from "@/lib/api/organizations/membership-transitions";
import {
  attemptOnboardingEmail,
  stageOrgMembershipChangedEmail,
  type StagedOnboardingEmail,
} from "@/lib/email";
import { notifyOrgRoleChanged } from "@/lib/novu/org-workflows";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { scheduleAfter } from "@/lib/api/after-safe";
import { getAppUrl } from "@/lib/url";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import {
  MEMBER_STATUS_LABEL,
  MemberRoleSchema,
  PersonaSchema,
  memberRoleLabel,
} from "@/lib/labels/org-labels";
import {
  MEMBER_EXPERT_SELECT,
  memberExpertOf,
} from "@/lib/data/org-members-query";
import { readMemberPlaces } from "@/lib/data/org-member-places";

const MemberStatusSchema = z.enum([
  "PENDING",
  "ACTIVE",
  "SUSPENDED",
  "REMOVED",
]);

const PatchBodySchema = z
  .object({
    role: MemberRoleSchema.optional(),
    // null removes the persona; absent leaves it.
    persona: PersonaSchema.nullable().optional(),
    status: MemberStatusSchema.optional(),
    departmentLabel: z.string().max(100).nullable().optional(),
    // Explicit expert payout routing. Only applied when the effective
    // persona is EXPERT (otherwise ignored); overrides the persona default.
    payoutRecipient: z.enum(["SELF", "ORGANIZATION"]).optional(),
  })
  .refine(
    (v) =>
      v.role !== undefined ||
      v.persona !== undefined ||
      v.status !== undefined ||
      v.departmentLabel !== undefined ||
      v.payoutRecipient !== undefined,
    {
      message:
        "PATCH body must contain at least one of role/persona/status/departmentLabel/payoutRecipient",
    },
  );

export async function GET(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; memberId: string }>;
  },
) {
  const { orgId, memberId } = await params;
  // `members.read` (the same grant as the member list) can read other
  // members' details; everyone else only THEIR OWN membership, so no member
  // can enumerate peers' emails/profile ids. Was a MANAGER rank floor, which
  // let BILLING_ADMIN open members the list refuses and kept SUPPORT out of
  // members it can list (#1527 P0-4).
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) return access.error;

  const membership = await prisma.orgMembership.findFirst({
    relationLoadStrategy: "join",
    where: { id: memberId, organizationId: orgId },
    include: {
      user: {
        select: { id: true, name: true, email: true, image: true },
      },
      learnerProfile: { select: { id: true } },
      expertProfile: { select: MEMBER_EXPERT_SELECT },
    },
  });
  if (!membership) {
    return NextResponse.json({ error: "Member not found" }, { status: 404 });
  }

  const isSelf = membership.id === access.member.id;
  if (!isSelf && !hasOrgPermission(access.member, "members.read")) {
    return NextResponse.json(
      { error: "Insufficient role to view other members" },
      { status: 403 },
    );
  }

  // #1851 — payout routing and the rate-card override are finance data; the
  // member list already hides them without `payouts.read`, and the detail
  // now matches it (MANAGER and SUPPORT read members, not their pay).
  const canSeePay = isSelf || hasOrgPermission(access.member, "payouts.read");
  const shaped = {
    ...membership,
    expertProfile: memberExpertOf(membership.expertProfile),
    ...(!canSeePay && {
      payoutRecipient: undefined,
      rateCardOverrideId: undefined,
    }),
  };
  // Another person's places are the seat roster: `programs.read` only.
  const programs = hasOrgPermission(access.member, "programs.read")
    ? await readMemberPlaces(membership.id)
    : undefined;
  return NextResponse.json({ membership: shaped, programs });
}

type MemberPatch = z.infer<typeof PatchBodySchema>;
type MemberRow = Awaited<
  ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>
>;

/** The role and persona a PATCH leaves the row with. */
function nextGrant(patch: MemberPatch, current: MemberRow) {
  return {
    role: patch.role ?? current.role,
    persona: patch.persona === undefined ? current.persona : patch.persona,
  };
}

/** The non-status columns a PATCH writes. */
function memberUpdateData(
  patch: MemberPatch,
  current: MemberRow,
  personaEffects: PersonaEffectResult | null,
) {
  // An explicit payout-recipient choice counts only when the resulting
  // persona is EXPERT, and wins over the persona default below it.
  const explicitPayout =
    patch.payoutRecipient !== undefined &&
    nextGrant(patch, current).persona === "EXPERT"
      ? patch.payoutRecipient
      : undefined;
  return {
    ...(patch.role !== undefined && { role: patch.role }),
    ...(patch.departmentLabel !== undefined && {
      departmentLabel: patch.departmentLabel,
    }),
    ...personaEffects,
    ...(explicitPayout !== undefined && { payoutRecipient: explicitPayout }),
  };
}

/** The audit rows a PATCH writes, in the same transaction as the change. */
async function auditMemberChange(
  tx: Tx,
  args: {
    orgId: string;
    actorOrgMembershipId: string;
    current: MemberRow;
    updated: MemberRow;
    patch: MemberPatch;
    roleChanged: boolean;
    statusChanged: boolean;
    withdrawn: WithdrawnPlans | null;
  },
): Promise<void> {
  const { current, updated, patch } = args;
  const base = {
    organizationId: args.orgId,
    actorOrgMembershipId: args.actorOrgMembershipId,
    targetOrgMembershipId: current.id,
  };
  // #1851 decision 5 — a payout-recipient change is a money event: its own
  // PAYOUT-category row, visible to the finance readers.
  if (updated.payoutRecipient !== current.payoutRecipient) {
    await auditPayoutRecipientChange(tx, {
      ...base,
      from: current.payoutRecipient,
      to: updated.payoutRecipient,
      viaRoleChange: args.roleChanged,
    });
  }
  const details = {
    from: {
      role: current.role,
      persona: current.persona,
      status: current.status,
    },
    to: {
      role: updated.role,
      persona: updated.persona,
      status: patch.status ?? current.status,
    },
    ...args.withdrawn,
  };
  if (args.roleChanged) {
    // A role decides who may read the organisation's team chats.
    await markChatDirty(tx, [
      { scope: "ORGANIZATION", scopeId: args.orgId, userId: current.userId },
    ]);
    await tx.orgAuditLog.create({
      data: {
        ...base,
        category: "MEMBER",
        action: AUDIT_ACTIONS.MEMBER.ROLE_CHANGE,
        description: `Role: ${memberRoleLabel(current.role, current.persona)} → ${memberRoleLabel(updated.role, updated.persona)}`,
        details,
      },
    });
  }
  if (args.statusChanged) {
    await tx.orgAuditLog.create({
      data: {
        ...base,
        category: "MEMBER",
        action: AUDIT_ACTIONS.MEMBER.STATUS_CHANGE,
        description: `Status: ${MEMBER_STATUS_LABEL[current.status]} → ${MEMBER_STATUS_LABEL[patch.status ?? current.status]}`,
        details,
      },
    });
  }
}

/** A change of where an expert is paid needs a fresh sign-in; the transaction rolls back and answers `response`. */
class StepUpRequiredError extends Error {
  constructor(readonly response: NextResponse) {
    super("Changing the payout recipient needs a fresh sign-in");
  }
}

/** Maps a guard refusal or an `httpStatus`-tagged error onto the response. */
function errorResponse(err: unknown): NextResponse | null {
  if (err instanceof StepUpRequiredError) return err.response;
  if (err instanceof MembershipGuardError) {
    return NextResponse.json(
      {
        error: err.message,
        code: err.code,
        ...(err.counts && { counts: err.counts }),
        ...(err.sessions && { sessions: err.sessions }),
      },
      { status: err.httpStatus },
    );
  }
  if (err instanceof IllegalTransitionError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.httpStatus },
    );
  }
  if (err instanceof Error && "httpStatus" in err) {
    const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
    return NextResponse.json({ error: err.message }, { status });
  }
  return null;
}

function reportAndRethrow(err: unknown): never {
  Sentry.captureException(err instanceof Error ? err : new Error(String(err)), {
    tags: { subsystem: "organizations" },
  });
  throw err;
}

async function emitMembershipStatusWebhook(
  tx: Tx,
  args: {
    orgId: string;
    memberId: string;
    statusChanged: boolean;
    previousStatus: MemberRow["status"];
    nextStatus: MemberPatch["status"];
    userId: string;
    role: MemberRow["role"];
    persona: MemberRow["persona"];
  },
): Promise<void> {
  if (!args.statusChanged) return;
  if (args.previousStatus === "ACTIVE" && args.nextStatus === "SUSPENDED") {
    await dispatchWebhookEvent({
      prisma: tx,
      organizationId: args.orgId,
      eventType: "member.removed",
      payload: {
        orgMembershipId: args.memberId,
        userId: args.userId,
        role: args.role,
        persona: args.persona,
        previousStatus: "ACTIVE",
        reason: "suspended",
      },
    });
  } else if (
    args.previousStatus === "SUSPENDED" &&
    args.nextStatus === "ACTIVE"
  ) {
    await dispatchWebhookEvent({
      prisma: tx,
      organizationId: args.orgId,
      eventType: "member.added",
      payload: {
        orgMembershipId: args.memberId,
        userId: args.userId,
        role: args.role,
        persona: args.persona,
        previousStatus: "SUSPENDED",
        source: "reactivated",
      },
    });
  }
}

/**
 * An expert who stops being active here must host nothing on the organisation's
 * plans, and those plans leave sale; a reinstated expert gets them back.
 */
async function moveExpertPlans(
  tx: Tx,
  args: {
    orgId: string;
    memberId: string;
    current: MemberRow;
    patch: MemberPatch;
  },
): Promise<{ withdrawn: WithdrawnPlans | null; restored: number }> {
  const { current, patch } = args;
  const unchanged = { withdrawn: null, restored: 0 };
  if (current.persona !== "EXPERT" || !current.expertProfileId) {
    return unchanged;
  }
  const expert = {
    organizationId: args.orgId,
    expertProfileId: current.expertProfileId,
  };
  const staysActive =
    nextGrant(patch, current).persona === "EXPERT" &&
    (patch.status ?? current.status) === "ACTIVE";
  if (current.status === "ACTIVE" && !staysActive) {
    const now = new Date();
    await assertHostsNoSessions(tx, current, now);
    return {
      withdrawn: await withdrawExpertPlans(tx, expert, now),
      restored: 0,
    };
  }
  if (current.status === "SUSPENDED" && staysActive) {
    return {
      withdrawn: null,
      restored: await restoreWithdrawnPlans(tx, expert, args.memberId),
    };
  }
  return unchanged;
}

async function applyRoleAndStatusTransitions(
  tx: Tx,
  args: {
    orgId: string;
    memberId: string;
    current: MemberRow;
    patch: MemberPatch;
    actor: { kind: "member"; orgMembershipId: string; role: MemberRow["role"] };
    org: Parameters<typeof assertRoleChangeAllowed>[1]["org"];
    roleChanged: boolean;
    statusChanged: boolean;
  },
): Promise<{
  personaEffects: PersonaEffectResult | null;
  ended: EndedSessions[];
  suspendedPlaces: SuspendedPlace[];
  withdrawn: WithdrawnPlans | null;
  plansChanged: boolean;
}> {
  const { current, patch, actor, orgId, memberId } = args;
  let personaEffects: PersonaEffectResult | null = null;
  let ended: EndedSessions[] = [];
  let suspendedPlaces: SuspendedPlace[] = [];

  if (args.roleChanged) {
    const to = nextGrant(patch, current);
    await assertRoleChangeAllowed(tx, {
      membership: current,
      to,
      actor,
      org: args.org,
    });
    if (to.persona !== current.persona) {
      personaEffects = await applyMembershipPersonaEffects(tx, {
        userId: current.userId,
        persona: to.persona,
      });
    }
  }

  if (args.statusChanged && patch.status !== undefined) {
    await assertStatusChangeAllowed(tx, {
      membership: current,
      to: patch.status,
      actor,
    });
    await transitionMembership(tx, {
      where: { id: memberId, organizationId: orgId },
      to: patch.status,
    });
    if (patch.status === "SUSPENDED") {
      ({ ended } = await revokeOrgManagedUserSessions(
        tx,
        orgId,
        current.userId,
      ));
      suspendedPlaces = await suspendTeamPlacesInTx(tx, orgId, current.userId);
    }
  }

  const { withdrawn, restored } = await moveExpertPlans(tx, args);
  return {
    personaEffects,
    ended,
    suspendedPlaces,
    withdrawn,
    plansChanged: withdrawn !== null || restored > 0,
  };
}

export async function PATCH(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; memberId: string }>;
  },
) {
  const { orgId, memberId } = await params;
  const access = await requireOrgAccess(orgId, {
    requireActive: true,
    expectUser: true,
  });
  if (access.error) return access.error;

  const raw = await req.json().catch(() => null);
  const parsed = PatchBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const patch = parsed.data;

  const touchesPeople =
    patch.role !== undefined ||
    patch.persona !== undefined ||
    patch.status !== undefined ||
    patch.departmentLabel !== undefined;
  if (touchesPeople && !hasOrgPermission(access.member, "members.manage")) {
    return NextResponse.json(
      { error: "Insufficient role to manage members" },
      { status: 403 },
    );
  }
  if (
    patch.payoutRecipient !== undefined &&
    !hasOrgPermission(access.member, "members.payoutRecipient.change")
  ) {
    return NextResponse.json(
      {
        error:
          "Only an Owner or Billing admin can change where an expert is paid.",
        code: "PAYOUT_RECIPIENT_REQUIRES_FINANCE",
      },
      { status: 403 },
    );
  }
  const actor = {
    kind: "member" as const,
    orgMembershipId: access.member.id,
    role: access.member.role,
  };

  if (patch.status === "REMOVED") {
    if (
      patch.role !== undefined ||
      patch.persona !== undefined ||
      patch.departmentLabel !== undefined ||
      patch.payoutRecipient !== undefined
    ) {
      return NextResponse.json(
        { error: "Remove a member on its own, without other changes." },
        { status: 400 },
      );
    }
    try {
      await removeMember({
        orgId,
        memberId,
        actor,
        actorUserId: access.session.user.id,
        force: new URL(req.url).searchParams.get("force") === "true",
      });
      const membership = await prisma.orgMembership.findFirst({
        where: { id: memberId, organizationId: orgId },
      });
      return NextResponse.json({ membership });
    } catch (err) {
      return errorResponse(err) ?? reportAndRethrow(err);
    }
  }

  let stagedRoleEmail: StagedOnboardingEmail | null = null;
  let stagedRoleBells: StagedTrigger[] = [];
  let stagedSessionEnds: EndedSessions[] = [];
  let stagedPlaces: SuspendedPlace[] = [];
  let plansChangedOf: string | null = null;

  try {
    const result = await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          stagedRoleEmail = null;
          stagedRoleBells = [];
          stagedSessionEnds = [];
          stagedPlaces = [];
          plansChangedOf = null;
          const current = await tx.orgMembership.findFirst({
            where: { id: memberId, organizationId: orgId },
          });
          if (!current) {
            throw Object.assign(new Error("Member not found"), {
              httpStatus: 404,
            });
          }

          assertNotTombstone(current);
          // Even a label-only edit on an OWNER, MAINTAINER or BILLING_ADMIN row needs an OWNER.
          if (touchesPeople) assertActorMayManage(actor, current.role);

          // A role or persona edit; both run through the same guard.
          const grant = nextGrant(patch, current);
          const roleChanged =
            grant.role !== current.role || grant.persona !== current.persona;
          const statusChanged =
            patch.status !== undefined && patch.status !== current.status;

          const transitions = await applyRoleAndStatusTransitions(tx, {
            orgId,
            memberId,
            current,
            patch,
            actor,
            org: access.org,
            roleChanged,
            statusChanged,
          });

          stagedSessionEnds = transitions.ended;
          stagedPlaces = transitions.suspendedPlaces;
          plansChangedOf = transitions.plansChanged
            ? current.expertProfileId
            : null;
          const otherData = memberUpdateData(
            patch,
            current,
            transitions.personaEffects,
          );
          // Asked for or a side effect of a persona change, as the payout routing door asks.
          if (
            otherData.payoutRecipient !== undefined &&
            otherData.payoutRecipient !== current.payoutRecipient
          ) {
            const stale = requireFreshSession(access.session);
            if (stale) throw new StepUpRequiredError(stale);
          }
          const updated =
            Object.keys(otherData).length > 0
              ? await tx.orgMembership.update({
                  where: { id: memberId },
                  data: otherData,
                })
              : await tx.orgMembership.findUniqueOrThrow({
                  where: { id: memberId },
                });

          if (roleChanged || statusChanged) {
            await recomputeIndependenceAcross(tx, [current, updated]);
          }

          await auditMemberChange(tx, {
            orgId,
            actorOrgMembershipId: access.member.id,
            current,
            updated,
            patch,
            roleChanged,
            statusChanged,
            withdrawn: transitions.withdrawn,
          });

          await emitMembershipStatusWebhook(tx, {
            orgId,
            memberId,
            statusChanged,
            previousStatus: current.status,
            nextStatus: patch.status,
            userId: updated.userId,
            role: updated.role,
            persona: updated.persona,
          });

          if (roleChanged) {
            const actorName =
              access.session.user.name ??
              access.session.user.email ??
              "An operator";
            const dashboardUrl = `${getAppUrl()}/dashboard/organization/${orgId}/home`;
            stagedRoleEmail = await stageOrgMembershipChangedEmail(
              {
                userId: current.userId,
                orgMembershipId: memberId,
                kind: "ROLE_CHANGED",
                orgName: access.org.name,
                roleBefore: memberRoleLabel(current.role, current.persona),
                roleAfter: memberRoleLabel(updated.role, updated.persona),
                actorName,
                dashboardUrl,
              },
              tx,
            );
            {
              stagedRoleBells =
                (await notifyOrgRoleChanged(
                  current.userId,
                  {
                    organizationId: orgId,
                    orgName: access.org.name,
                    previousRole: memberRoleLabel(
                      current.role,
                      current.persona,
                    ),
                    newRole: memberRoleLabel(updated.role, updated.persona),
                    changedByName: actorName,
                    dashboardUrl,
                  },
                  { tx },
                )) ?? [];
            }
          }

          return updated;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
    await stampSessionEnds(stagedSessionEnds);
    await takeBackRoomAccess(stagedPlaces);
    if (plansChangedOf) {
      await purgePlanSurfaces({
        expertProfileId: plansChangedOf,
        organizationId: orgId,
      });
    }

    if (stagedRoleEmail || stagedRoleBells.length > 0) {
      const staged = stagedRoleEmail;
      const bells = stagedRoleBells;
      await scheduleAfter(async () => {
        await Promise.allSettled([
          ...bells.map((row) => attemptTrigger(row)),
          ...(staged ? [attemptOnboardingEmail(staged)] : []),
        ]);
      }, "member.onboarding-email");
    }

    return NextResponse.json({ membership: result });
  } catch (err) {
    return errorResponse(err) ?? reportAndRethrow(err);
  }
}

export async function DELETE(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; memberId: string }>;
  },
) {
  const { orgId, memberId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "members.manage",
    requireActive: true,
    expectUser: true,
  });
  if (access.error) return access.error;

  try {
    // The same removal PATCH → REMOVED runs. An OWNER may force past seats and
    // money in progress with ?force=true, never past sessions the expert hosts here.
    await removeMember({
      orgId,
      memberId,
      actor: { orgMembershipId: access.member.id, role: access.member.role },
      actorUserId: access.session.user.id,
      force: new URL(req.url).searchParams.get("force") === "true",
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return errorResponse(err) ?? reportAndRethrow(err);
  }
}
