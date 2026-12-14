/**
 * The persona-driven side effects for an OrgMembership row, in one place: which
 * profile link to set and the default `payoutRecipient`. Every membership
 * writer (invitation accept, member edit, SSO join, org create) spreads the
 * result next to `persona`, so the CHECK `org_membership_persona_matches_profile`
 * cannot be broken by a forgotten field.
 *
 *   - LEARNER → ensure a LearnerProfile; only the learner link is set.
 *   - EXPERT  → ensure an ExpertProfile ("General" placeholder domain, WEEKLY
 *     schedule, PENDING_VERIFICATION); only the expert link is set.
 *   - null    → neither link; the member only manages.
 *
 * Both creators refuse a STAFF or ADMIN account on `tx` before the write.
 * Persona-change legality (no move between EXPERT and LEARNER with history)
 * lives in `lib/enterprise/membership-guards.ts`.
 */

import { ensureConsulteeProfile } from "@/lib/profiles/ensure-consultee-profile";
import { refuseBackofficePersona } from "@/lib/profiles/backoffice-persona";
import type { PrismaLike } from "@/lib/prisma";
import type { PayoutRecipient, Persona } from "@prisma/client";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { PAYOUT_RECIPIENT_NAME } from "@/lib/labels/org-labels";

export type PersonaEffectInput = {
  userId: string;
  persona: Persona | null;
};

export type PersonaEffectResult = {
  persona: Persona | null;
  learnerProfileId: string | null;
  expertProfileId: string | null;
  payoutRecipient: "SELF" | "ORGANIZATION";
};

export async function applyMembershipPersonaEffects(
  tx: PrismaLike,
  input: PersonaEffectInput,
): Promise<PersonaEffectResult> {
  const { userId, persona } = input;
  if (persona === "LEARNER") {
    return {
      persona,
      learnerProfileId: await ensureConsulteeProfile(tx, userId),
      expertProfileId: null,
      payoutRecipient: "SELF",
    };
  }
  if (persona === "EXPERT") {
    return {
      persona,
      learnerProfileId: null,
      expertProfileId: await ensureConsultantProfile(tx, userId),
      payoutRecipient: "SELF",
    };
  }
  return {
    persona: null,
    learnerProfileId: null,
    expertProfileId: null,
    payoutRecipient: "SELF",
  };
}

/**
 * Lazy-create an `ExpertProfile` for the user; returns the existing one
 * without a write. New rows are PENDING_VERIFICATION, hidden from explore
 * until a platform admin reviews them.
 */
export async function ensureConsultantProfile(
  tx: PrismaLike,
  userId: string,
): Promise<string> {
  const existing = await tx.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (existing) return existing.id;

  await refuseBackofficePersona(tx, userId);
  const placeholderDomain = await tx.expertiseDomain.upsert({
    where: { name: "General" },
    create: { name: "General" },
    update: {},
    select: { id: true },
  });
  const created = await tx.expertProfile.create({
    data: {
      userId,
      domainId: placeholderDomain.id,
      scheduleType: "WEEKLY",
    },
    select: { id: true },
  });
  return created.id;
}

/**
 * Recompute `ConsultantProfile.isIndependent` from current membership
 * state. Call this AFTER any membership mutation that touches the
 * consultant's expert-persona memberships:
 *   - PATCH /api/organizations/[orgId]/members/[memberId] (role / status change)
 *   - DELETE /api/organizations/[orgId]/members/[memberId] (soft-delete)
 *   - invitation accept (create EXPERT via accept flow)
 *   - SSO auto-join (create EXPERT via custom session hook)
 *
 * Rule: `isIndependent = true` iff the consultant has ZERO active
 * expert-persona memberships at HOST-capable orgs (`organization.canHost = true`). The
 * flag drives the "Hosted by X" badge on the marketplace explore page.
 *
 * Idempotent: safe to call multiple times. Only HOST-capable orgs count
 * — a sponsor-only org doesn't host the expert in the marketplace sense.
 *
 * Backfill: `prisma/scripts/backfill-isindependent.ts` walks every
 * ConsultantProfile and runs this once.
 */
export async function recomputeConsultantIsIndependent(
  tx: PrismaLike,
  consultantProfileId: string,
): Promise<void> {
  const activeExpertCount = await tx.orgMembership.count({
    where: {
      expertProfileId: consultantProfileId,
      persona: "EXPERT",
      status: "ACTIVE",
      organization: { canHost: true },
    },
  });
  await tx.expertProfile.update({
    where: { id: consultantProfileId },
    data: { isIndependent: activeExpertCount === 0 },
  });
}

/**
 * Recomputes `isIndependent` for every distinct expert profile an expert
 * persona held before or holds after a change, so a move into the persona
 * counts as well as a move out of it.
 */
export async function recomputeIndependenceAcross(
  tx: PrismaLike,
  rows: Array<{ persona: Persona | null; expertProfileId: string | null }>,
): Promise<void> {
  const ids = new Set(
    rows
      .filter((r) => r.persona === "EXPERT" && r.expertProfileId)
      .map((r) => r.expertProfileId as string),
  );
  for (const id of ids) await recomputeConsultantIsIndependent(tx, id);
}

/**
 * Writes the PAYOUT-category audit row for an expert member's payout-recipient
 * change. A recipient change is a money event (#1851 decision 5), so it gets
 * its own row that the finance readers can see. Both the member PATCH and
 * the Org › Payouts routing endpoint (#1846) write it through here, so the
 * row has one shape wherever the change comes from.
 */
export async function auditPayoutRecipientChange(
  tx: PrismaLike,
  args: {
    organizationId: string;
    actorOrgMembershipId: string;
    targetOrgMembershipId: string;
    from: PayoutRecipient;
    to: PayoutRecipient;
    viaRoleChange: boolean;
  },
): Promise<void> {
  await tx.orgAuditLog.create({
    data: {
      organizationId: args.organizationId,
      actorOrgMembershipId: args.actorOrgMembershipId,
      targetOrgMembershipId: args.targetOrgMembershipId,
      category: "PAYOUT",
      action: AUDIT_ACTIONS.PAYOUT.PAYOUT_RECIPIENT_CHANGED,
      description: `Payout recipient: ${PAYOUT_RECIPIENT_NAME[args.from]} → ${PAYOUT_RECIPIENT_NAME[args.to]}`,
      details: {
        from: args.from,
        to: args.to,
        viaRoleChange: args.viaRoleChange,
      },
    },
  });
}
