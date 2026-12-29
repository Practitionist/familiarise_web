import type { OrgRole, MemberStatus, Persona, Prisma } from "@prisma/client";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { LIVE_PARTICIPANT_STATUSES } from "@/lib/booking/participants";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import type { HostedSession } from "./removal-obligations";
import { isBlockedPersonaTransition } from "./role-transitions";

/**
 * #1846 bucket C — the one membership guard. The dashboard PATCH/DELETE and
 * bulk import both ask these functions whether a role or status move is
 * allowed, so the channels can no longer disagree about who may become what.
 *
 * Every function runs inside the caller's transaction. The last-OWNER count is
 * only race-safe when that transaction is Serializable (N4): two OWNERs
 * demoting each other each read the other's row, and SSI aborts one of them.
 */

export type MembershipGuardCode =
  | "SELF_CHANGE"
  | "ROLE_REQUIRES_OWNER"
  | "ROLE_TRANSITION_BLOCKED"
  | "REMOVE_AND_REINVITE"
  | "NOT_AN_EXPERT"
  | "MEMBER_REQUIRES_PERSONA"
  | "EXPERT_REQUIRES_CANHOST"
  | "LEARNER_REQUIRES_CANSPONSOR"
  | "LAST_OWNER"
  | "PENDING_REQUIRES_ACCEPT"
  | "ALREADY_MEMBER"
  | "MEMBER_ERASED"
  | "INVITATION_NOT_PENDING"
  | "REMOVED_REQUIRES_REINVITE"
  | "MEMBER_HAS_OBLIGATIONS"
  | "EXPERT_HOSTS_SESSIONS";

export class MembershipGuardError extends Error {
  constructor(
    readonly code: MembershipGuardCode,
    message: string,
    readonly httpStatus: 400 | 403 | 409,
    readonly counts?: Record<string, number>,
    /** The bookings an `EXPERT_HOSTS_SESSIONS` refusal names. */
    readonly sessions?: readonly HostedSession[],
  ) {
    super(message);
    this.name = "MembershipGuardError";
  }
}

/** Who is acting. A dashboard member acts under their own role. */
export type MembershipActor = {
  kind: "member";
  orgMembershipId: string;
  role: OrgRole;
};

export interface GuardedMembership {
  id: string;
  organizationId: string;
  userId: string;
  role: OrgRole;
  persona: Persona | null;
  status: MemberStatus;
  expertProfileId: string | null;
}

type MembershipReader = Pick<Tx, "orgMembership">;

/** The membership that makes an expert an active expert of an organisation. */
const activeExpertMembership = (expertProfileId: string) =>
  ({
    expertProfileId,
    status: "ACTIVE",
    persona: "EXPERT",
  }) satisfies Prisma.OrgMembershipWhereInput;

/**
 * An expert delivers, or edits, an organisation's plan only while an ACTIVE
 * member of that organisation with the EXPERT persona.
 */
export function activeOrgExpertWhere(
  organizationId: string,
  expertProfileId: string,
): Prisma.OrgMembershipWhereInput {
  return { organizationId, ...activeExpertMembership(expertProfileId) };
}

/**
 * The webinar or class plans an expert manages as their named expert: a
 * personal plan, or an organisation's plan while an active expert member of it.
 */
export function managedAsNamedExpertWhere(expertProfileId: string) {
  return {
    expertProfileId,
    OR: [
      { organizationId: null },
      {
        organization: {
          orgMemberships: { some: activeExpertMembership(expertProfileId) },
        },
      },
    ],
  } satisfies Prisma.WebinarPlanWhereInput & Prisma.ClassPlanWhereInput;
}

/** `managedAsNamedExpertWhere` for a plan of any kind and a person known by user id. */
export function managedByExpertUserWhere(userId: string) {
  return {
    expertProfile: { userId },
    OR: [
      { organizationId: null },
      {
        organization: {
          orgMemberships: {
            some: {
              userId,
              status: "ACTIVE" as const,
              persona: "EXPERT" as const,
            },
          },
        },
      },
    ],
  };
}

/** `mayHostSession` for a collaborator, as a plan filter: not on an organisation's plan while it has suspended them. */
export function notSuspendedByPlanOrgWhere(userId: string) {
  return {
    OR: [
      { organizationId: null },
      {
        organization: {
          orgMemberships: { none: { userId, status: "SUSPENDED" } },
        },
      },
    ],
  } satisfies Prisma.WebinarPlanWhereInput & Prisma.ClassPlanWhereInput;
}

export const NOT_ACTIVE_ORG_EXPERT_REFUSAL = {
  code: "NOT_ACTIVE_ORG_EXPERT",
  error:
    "Only an active expert of the organisation that owns this plan can change it.",
} as const;

/** Null when the plan's expert may edit it; the refusal when an org plan's expert is no longer an active member. */
export async function orgPlanEditRefusal(
  db: PrismaLike,
  plan: { organizationId: string | null },
  expertProfileId: string,
): Promise<typeof NOT_ACTIVE_ORG_EXPERT_REFUSAL | null> {
  return (await mayDeliverPlan(db, plan, expertProfileId))
    ? null
    : NOT_ACTIVE_ORG_EXPERT_REFUSAL;
}

/**
 * Whether the expert a session belongs to may host it: always on a personal
 * plan, on an organisation's plan only while its active expert.
 */
export async function mayDeliverPlan(
  db: MembershipReader,
  plan: { organizationId: string | null } | null | undefined,
  expertProfileId: string,
): Promise<boolean> {
  if (!plan?.organizationId) return true;
  return isActiveOrgExpert(db, plan.organizationId, expertProfileId);
}

/**
 * Whether an expert on a session's team may host it: the plan's own expert as
 * above, a collaborator unless the organisation has suspended them. A guest
 * collaborator has no membership there. Every door that admits a host asks this.
 */
export async function mayHostSession(
  db: MembershipReader,
  plan:
    | { expertProfileId: string | null; organizationId: string | null }
    | null
    | undefined,
  expertProfileId: string,
): Promise<boolean> {
  if (!plan?.organizationId) return true;
  if (plan.expertProfileId === expertProfileId) {
    return mayDeliverPlan(db, plan, expertProfileId);
  }
  const suspended = await db.orgMembership.count({
    where: {
      organizationId: plan.organizationId,
      status: "SUSPENDED",
      user: { expertProfile: { id: expertProfileId } },
    },
  });
  return suspended === 0;
}

/** Which of these users may not host a session of this plan (`mayHostSession`). */
export async function barredFromHosting(
  db: MembershipReader & Pick<Tx, "expertProfile">,
  plan: Parameters<typeof mayHostSession>[1],
  userIds: readonly string[],
): Promise<Set<string>> {
  const barred = new Set<string>();
  if (!plan?.organizationId || userIds.length === 0) return barred;
  const profiles = await db.expertProfile.findMany({
    where: { userId: { in: [...userIds] } },
    select: { id: true, userId: true },
  });
  for (const { id, userId } of profiles) {
    if (!(await mayHostSession(db, plan, id))) barred.add(userId);
  }
  return barred;
}

/**
 * Whether `expertProfileId` is the expert a plan names. On an organisation's
 * plan of any kind that holds only while they are its active expert.
 */
export async function isNamedExpertOfPlan(
  db: PrismaLike,
  plan:
    | { expertProfileId: string | null; organizationId: string | null }
    | null
    | undefined,
  expertProfileId: string | null | undefined,
): Promise<boolean> {
  if (!plan || !expertProfileId || expertProfileId !== plan.expertProfileId) {
    return false;
  }
  return mayDeliverPlan(db, plan, expertProfileId);
}

/** A trial's plan for `isNamedExpertOfPlan`: the trial names its own expert, the mentorship plan its organisation. */
export const trialPlanOf = (trial: {
  expertProfileId: string;
  mentorshipPlan: { organizationId: string | null };
}) => ({
  expertProfileId: trial.expertProfileId,
  organizationId: trial.mentorshipPlan.organizationId,
});

/** A webinar or class plan as a booking read carries it. */
type NamedExpertPlan = {
  organizationId: string | null;
  expertProfile: { id: string; userId: string } | null;
};

/**
 * Whether `userId` manages the webinar or class plan behind a booking as its
 * named expert: always on a personal plan, and on an organisation's plan only
 * while an active expert member. The membership is read for that expert alone.
 */
export async function managesGroupPlanAsNamedExpert(
  db: PrismaLike,
  booking: {
    webinar?: { webinarPlan: NamedExpertPlan } | null;
    class?: { classPlan: NamedExpertPlan } | null;
  },
  userId: string,
): Promise<boolean> {
  const plan = booking.webinar?.webinarPlan ?? booking.class?.classPlan;
  const expert = plan?.expertProfile;
  if (!plan || !expert || expert.userId !== userId) return false;
  return mayDeliverPlan(db, plan, expert.id);
}

export async function isActiveOrgExpert(
  db: MembershipReader,
  organizationId: string,
  expertProfileId: string,
): Promise<boolean> {
  const count = await db.orgMembership.count({
    where: activeOrgExpertWhere(organizationId, expertProfileId),
  });
  return count > 0;
}

/** Only an OWNER grants or takes away these roles. */
const OWNER_GATED_ROLES: ReadonlySet<OrgRole> = new Set([
  "OWNER",
  "MAINTAINER",
  "BILLING_ADMIN",
]);

const DEAD_OCCURRENCE = ["CANCELLED", "RESCHEDULED"] as const;

function actorHolds(
  actor: MembershipActor,
  key: "members.role.grant.governance" | "members.remove.force",
): boolean {
  // Both keys are role grants; the actor's persona grants neither.
  return hasOrgPermission({ role: actor.role, persona: null }, key);
}

function isSelf(actor: MembershipActor, orgMembershipId: string): boolean {
  return actor.orgMembershipId === orgMembershipId;
}

/**
 * A MAINTAINER manages MANAGER, SUPPORT and MEMBER rows only. Touching an OWNER, MAINTAINER or BILLING_ADMIN row, or granting one of
 * those roles, needs an OWNER.
 */
export function assertActorMayManage(
  actor: MembershipActor,
  targetRole: OrgRole,
  nextRole?: OrgRole,
): void {
  if (actorHolds(actor, "members.role.grant.governance")) return;
  if (
    OWNER_GATED_ROLES.has(targetRole) ||
    (nextRole !== undefined && OWNER_GATED_ROLES.has(nextRole))
  ) {
    throw new MembershipGuardError(
      "ROLE_REQUIRES_OWNER",
      "Only an Owner can grant or remove the Owner, Maintainer or Billing admin role.",
      403,
    );
  }
}

/**
 * Refuses when `orgMembershipId` is the org's only ACTIVE OWNER. Call it before
 * any move that takes an OWNER out of ACTIVE+OWNER (demote, suspend, remove).
 * It locks every ACTIVE OWNER row of the org in id order, as an erasure does:
 * the erasure is Read Committed, so Serializable alone does not see it.
 */
export async function assertNotLastOwner(
  tx: Pick<Tx, "$queryRaw">,
  organizationId: string,
  orgMembershipId: string,
): Promise<void> {
  const owners = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "OrgMembership"
    WHERE "organizationId" = ${organizationId}::uuid
      AND "role" = 'OWNER' AND "status" = 'ACTIVE'
    ORDER BY "id"
    FOR NO KEY UPDATE`;
  if (owners.every(({ id }) => id === orgMembershipId)) {
    throw new MembershipGuardError(
      "LAST_OWNER",
      "This is the organisation's only active Owner. Make another member an Owner first.",
      409,
    );
  }
}

/**
 * Whether a member with a persona has anything at this org that a persona
 * change would orphan: a booking or seat funded here, a program seat, a delivered
 * session, or an earning from this org's sessions.
 */
export async function countMemberHistory(
  tx: Pick<
    Tx,
    | "appointmentParticipant"
    | "payment"
    | "programAssignment"
    | "appointmentOccurrence"
    | "expertEarnings"
  >,
  m: GuardedMembership,
): Promise<number> {
  const orgId = m.organizationId;
  const counts = await Promise.all([
    tx.appointmentParticipant.count({
      where: { userId: m.userId, organizationId: orgId },
    }),
    tx.payment.count({ where: { userId: m.userId, organizationId: orgId } }),
    tx.programAssignment.count({ where: { orgMembershipId: m.id } }),
    m.expertProfileId
      ? tx.appointmentOccurrence.count({
          where: {
            expertProfileId: m.expertProfileId,
            appointment: { organizationId: orgId },
          },
        })
      : 0,
    m.expertProfileId
      ? tx.expertEarnings.count({
          where: {
            expertProfileId: m.expertProfileId,
            payment: { appointment: { organizationId: orgId } },
          },
        })
      : 0,
  ]);
  return counts.reduce((sum, n) => sum + n, 0);
}

export interface RoleChangeInput {
  membership: GuardedMembership;
  to: { role: OrgRole; persona: Persona | null };
  actor: MembershipActor;
  org: { canHost: boolean; canSponsor: boolean };
}

/** REMOVED and ERASED rows are tombstones: no field on them changes here. */
export function assertNotTombstone(m: Pick<GuardedMembership, "status">): void {
  if (m.status === "REMOVED" || m.status === "ERASED") {
    throw new MembershipGuardError(
      "REMOVED_REQUIRES_REINVITE",
      "This member was removed. Send them a new invitation to bring them back.",
      409,
    );
  }
}

/**
 * A role or persona edit. Rungs switch freely (audited by the caller; OWNER
 * rules still apply). MEMBER must hold a persona. A persona is added to a row
 * without one, or removed or switched only while the member has no history
 * here; EXPERT and LEARNER never switch in place. Adding EXPERT needs an
 * expert profile that already exists: an edit must not mint one.
 */
export async function assertRoleChangeAllowed(
  tx: Parameters<typeof countMemberHistory>[0] &
    Pick<Tx, "$queryRaw" | "expertProfile">,
  input: RoleChangeInput,
): Promise<void> {
  const { membership: m, to, actor, org } = input;
  const roleChanged = to.role !== m.role;
  const personaChanged = to.persona !== m.persona;
  if (!roleChanged && !personaChanged) return;
  // A write on a tombstone would lazy-create a profile for an erased user;
  // a REMOVED row only comes back through an invitation.
  assertNotTombstone(m);

  if (isSelf(actor, m.id)) {
    throw new MembershipGuardError(
      "SELF_CHANGE",
      "You cannot change your own role. Ask another operator to do it for you.",
      403,
    );
  }
  assertActorMayManage(actor, m.role, roleChanged ? to.role : undefined);

  if (to.role === "MEMBER" && to.persona === null) {
    throw new MembershipGuardError(
      "MEMBER_REQUIRES_PERSONA",
      "A Member takes part as an Expert or a Learner. Choose one.",
      400,
    );
  }

  if (personaChanged) {
    if (isBlockedPersonaTransition(m.persona, to.persona)) {
      throw new MembershipGuardError(
        "ROLE_TRANSITION_BLOCKED",
        "Members cannot switch between Learner and Expert. Remove, then re-invite with the new persona.",
        409,
      );
    }
    if (m.persona !== null && (await countMemberHistory(tx, m)) > 0) {
      throw new MembershipGuardError(
        "REMOVE_AND_REINVITE",
        "Remove, then re-invite with the new persona. This member already has bookings, seats or earnings here.",
        409,
      );
    }
    if (to.persona === "EXPERT") {
      if (!org.canHost) {
        throw new MembershipGuardError(
          "EXPERT_REQUIRES_CANHOST",
          "Expert can only be assigned on host-capable organizations.",
          400,
        );
      }
      const profile = await tx.expertProfile.findUnique({
        where: { userId: m.userId },
        select: { id: true },
      });
      if (!profile) {
        throw new MembershipGuardError(
          "NOT_AN_EXPERT",
          "This account has no expert profile yet, so it cannot become an Expert.",
          400,
        );
      }
    }
    if (to.persona === "LEARNER" && !org.canSponsor) {
      throw new MembershipGuardError(
        "LEARNER_REQUIRES_CANSPONSOR",
        "Learner can only be assigned on sponsor-capable organizations.",
        400,
      );
    }
  }

  if (roleChanged && m.role === "OWNER" && m.status === "ACTIVE") {
    await assertNotLastOwner(tx, m.organizationId, m.id);
  }
}

export interface StatusChangeInput {
  membership: GuardedMembership;
  to: MemberStatus;
  actor: MembershipActor;
}

/**
 * Status moves other than removal (removal has its own obligations check in
 * `assertRemovable`). Nobody changes their own status, suspending the last
 * OWNER is refused (N4), a PENDING row only becomes ACTIVE by accepting its
 * invitation, and a REMOVED row only comes back through a new invitation.
 */
export async function assertStatusChangeAllowed(
  tx: Pick<Tx, "$queryRaw">,
  input: StatusChangeInput,
): Promise<void> {
  const { membership: m, to, actor } = input;
  if (to === m.status) return;

  if (isSelf(actor, m.id)) {
    throw new MembershipGuardError(
      "SELF_CHANGE",
      "You cannot change your own status. Ask another operator to do it for you.",
      403,
    );
  }
  assertActorMayManage(actor, m.role);
  assertNotTombstone(m);
  if (m.status === "PENDING" && to === "ACTIVE") {
    throw new MembershipGuardError(
      "PENDING_REQUIRES_ACCEPT",
      "This person has not accepted their invitation yet. They become active when they accept it.",
      409,
    );
  }
  if (m.role === "OWNER" && m.status === "ACTIVE" && to !== "ACTIVE") {
    await assertNotLastOwner(tx, m.organizationId, m.id);
  }
}

export interface RemovalObligations {
  upcomingSessions: number;
  liveSeats: number;
  overageInflight: number;
  unpaidEarnings: number;
  pendingRefunds: number;
  openDisputes: number;
}

/** Bookings on an expert's own plans; sessions on the organisation's are `readHostedSessions`'s. */
const onPersonalPlan = {
  OR: [
    { consultation: { consultationPlan: { organizationId: null } } },
    { mentorship: { mentorshipPlan: { organizationId: null } } },
    { webinar: { webinarPlan: { organizationId: null } } },
    { class: { classPlan: { organizationId: null } } },
    { trial: { mentorshipPlan: { organizationId: null } } },
  ],
} satisfies Prisma.AppointmentWhereInput;

/**
 * What removing this member would strand at THIS org: upcoming org sessions
 * they attend, or deliver on a plan of their own, live program seats, and money still moving on this
 * org's payments. Unpaid earnings count only this org's unsettled ones (N5):
 * a REFUNDED earning, or one from another org, no longer blocks the removal
 * forever, and neither does a refund on the member's personal booking.
 */
export async function countRemovalObligations(
  tx: Pick<
    Tx,
    | "appointmentOccurrence"
    | "programAssignment"
    | "overageEvent"
    | "expertEarnings"
    | "refund"
    | "dispute"
  >,
  m: GuardedMembership,
  now: Date,
): Promise<RemovalObligations> {
  const orgId = m.organizationId;
  const upcoming = {
    deletedAt: null,
    startsAt: { gt: now },
    completionStatus: { notIn: [...DEAD_OCCURRENCE] },
  };
  const [
    attending,
    delivering,
    liveSeats,
    overageInflight,
    unpaidEarnings,
    pendingRefunds,
    openDisputes,
  ] = await Promise.all([
    tx.appointmentOccurrence.count({
      where: {
        ...upcoming,
        appointment: {
          deletedAt: null,
          participants: {
            some: {
              userId: m.userId,
              organizationId: orgId,
              role: "LEARNER",
              status: { in: LIVE_PARTICIPANT_STATUSES },
            },
          },
        },
      },
    }),
    m.expertProfileId
      ? tx.appointmentOccurrence.count({
          where: {
            ...upcoming,
            expertProfileId: m.expertProfileId,
            appointment: {
              deletedAt: null,
              organizationId: orgId,
              ...onPersonalPlan,
            },
          },
        })
      : 0,
    tx.programAssignment.count({
      where: {
        orgMembershipId: m.id,
        status: { in: ["ACTIVE", "PAUSED"] },
        periodEnd: { gte: now },
      },
    }),
    tx.overageEvent.count({
      where: {
        chargeStatus: { in: ["PENDING", "ACCRUED"] },
        payment: { userId: m.userId, organizationId: orgId },
      },
    }),
    m.expertProfileId
      ? tx.expertEarnings.count({
          where: {
            expertProfileId: m.expertProfileId,
            status: {
              in: ["PENDING", "PENDING_TRUST", "HELD", "READY", "BATCHED"],
            },
            payment: { appointment: { organizationId: orgId } },
          },
        })
      : 0,
    tx.refund.count({
      where: {
        status: "PENDING",
        payment: { userId: m.userId, organizationId: orgId },
      },
    }),
    tx.dispute.count({
      where: {
        // Open = not yet terminal (WON/LOST/CHARGE_REFUNDED/WARNING_CLOSED).
        status: {
          in: [
            "WARNING_NEEDS_RESPONSE",
            "WARNING_UNDER_REVIEW",
            "NEEDS_RESPONSE",
            "UNDER_REVIEW",
          ],
        },
        payment: { userId: m.userId, organizationId: orgId },
      },
    }),
  ]);
  return {
    upcomingSessions: attending + delivering,
    liveSeats,
    overageInflight,
    unpaidEarnings,
    pendingRefunds,
    openDisputes,
  };
}

export interface RemovalInput {
  membership: GuardedMembership;
  actor: MembershipActor;
  /** OWNER-only override past the obligations check (#779 §C). */
  force: boolean;
  now: Date;
}

/**
 * The one removal guard behind DELETE and PATCH → REMOVED (ORG-07). Returns
 * the obligation counts so the audit row can record a forced removal.
 */
export async function assertRemovable(
  tx: Parameters<typeof countRemovalObligations>[0] & Pick<Tx, "$queryRaw">,
  input: RemovalInput,
): Promise<{ obligations: RemovalObligations; forced: boolean }> {
  const { membership: m, actor, force, now } = input;
  if (isSelf(actor, m.id)) {
    throw new MembershipGuardError(
      "SELF_CHANGE",
      "You cannot remove yourself. Ask another operator to do it for you.",
      403,
    );
  }
  assertActorMayManage(actor, m.role);
  if (m.role === "OWNER" && m.status === "ACTIVE") {
    await assertNotLastOwner(tx, m.organizationId, m.id);
  }

  const obligations = await countRemovalObligations(tx, m, now);
  const total = Object.values(obligations).reduce((sum, n) => sum + n, 0);
  if (total > 0 && !(force && actorHolds(actor, "members.remove.force"))) {
    throw new MembershipGuardError(
      "MEMBER_HAS_OBLIGATIONS",
      "This member still has upcoming sessions, program seats or money in progress here. Settle those first, or ask an Owner to remove them anyway.",
      409,
      { ...obligations },
    );
  }
  return { obligations, forced: total > 0 };
}
