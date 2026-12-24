import type {
  CollaboratorRole,
  CollaboratorTier,
  Prisma,
} from "@prisma/client";
import type { PrismaLike, Tx } from "@/lib/prisma";

export type PlanType = "webinar" | "class";

/** A webinar or class plan, the only plans that carry collaborators. */
export type PlanRef = { planType: PlanType; planId: string };

/** The plan whose team works on a booking, or null for a 1:1, which has none. */
export function teamPlanOf(
  booking:
    | {
        webinar?: { webinarPlan?: { id: string } | null } | null;
        class?: { classPlan?: { id: string } | null } | null;
      }
    | null
    | undefined,
): PlanRef | null {
  const webinarPlanId = booking?.webinar?.webinarPlan?.id;
  if (webinarPlanId) return { planType: "webinar", planId: webinarPlanId };
  const classPlanId = booking?.class?.classPlan?.id;
  return classPlanId ? { planType: "class", planId: classPlanId } : null;
}

/** One collaborator on a plan's team, as money and access code read them. */
export type TeamMember = {
  collaboratorId: string;
  expertProfileId: string;
  userId: string;
  role: CollaboratorRole;
  tier: CollaboratorTier;
  revenueShareBps: number;
};

const TEAM_MEMBER_SELECT = {
  id: true,
  expertProfileId: true,
  role: true,
  tier: true,
  revenueShareBps: true,
  expertProfile: { select: { userId: true } },
} satisfies Prisma.CollaboratorSelect;

type TeamMemberRow = Prisma.CollaboratorGetPayload<{
  select: typeof TEAM_MEMBER_SELECT;
}>;

const toTeamMember = (row: TeamMemberRow): TeamMember => ({
  collaboratorId: row.id,
  expertProfileId: row.expertProfileId,
  userId: row.expertProfile.userId,
  role: row.role,
  tier: row.tier,
  revenueShareBps: row.revenueShareBps,
});

export function planWhere(ref: PlanRef): Prisma.CollaboratorWhereInput {
  return ref.planType === "webinar"
    ? { webinarPlanId: ref.planId }
    : { classPlanId: ref.planId };
}

/**
 * The plan's appointments a collaborator is party to: live, not called off.
 * An Appointment carries no status of its own; the event row does.
 */
export function livePlanAppointmentsWhere(
  ref: PlanRef,
): Prisma.AppointmentWhereInput {
  return {
    deletedAt: null,
    ...(ref.planType === "webinar"
      ? {
          webinar: {
            webinarPlanId: ref.planId,
            deletedAt: null,
            status: { not: "CANCELLED" },
          },
        }
      : {
          class: {
            classPlanId: ref.planId,
            deletedAt: null,
            status: { not: "CANCELLED" },
          },
        }),
  };
}

/**
 * Orders this transaction after every earlier holder on the plan, so team
 * changes and schedule changes on one plan queue. A Read Committed caller's
 * later statements see those holders' commits. A Serializable caller that
 * queued behind one fails with 40001, so it must run inside
 * `withSerializableRetry`, which replays it on a fresh snapshot. The write
 * keeps every value and changes no key column, so it takes the NO KEY UPDATE
 * row lock and never blocks an insert of a row that references the plan.
 */
export async function lockPlanRow(tx: Tx, ref: PlanRef): Promise<void> {
  if (ref.planType === "webinar") {
    await tx.$executeRaw`UPDATE "WebinarPlan" SET "updatedAt" = "updatedAt" WHERE "id" = ${ref.planId}`;
  } else {
    await tx.$executeRaw`UPDATE "ClassPlan" SET "updatedAt" = "updatedAt" WHERE "id" = ${ref.planId}`;
  }
}

/** Who is on the plan's team right now. An erased profile is never on it. */
export async function currentTeam(
  db: PrismaLike,
  ref: PlanRef,
): Promise<TeamMember[]> {
  const rows = await db.collaborator.findMany({
    where: {
      ...planWhere(ref),
      status: "ACCEPTED",
      expertProfile: { deletedAt: null },
    },
    select: TEAM_MEMBER_SELECT,
    orderBy: [{ acceptedAt: "asc" }, { id: "asc" }],
  });
  return rows.map(toTeamMember);
}

/**
 * Who was on the plan's team at `at`: accepted at or before it and not ended
 * by it. Reads the rows' own period, so the answer is the same whenever it is
 * asked, which is what a payment split retried later depends on.
 * `liveProfilesOnly` leaves out a member whose profile is erased today.
 */
export async function teamAsOf(
  db: PrismaLike,
  ref: PlanRef,
  at: Date,
  opts: { liveProfilesOnly?: boolean } = {},
): Promise<TeamMember[]> {
  const rows = await db.collaborator.findMany({
    where: {
      ...planWhere(ref),
      acceptedAt: { lte: at },
      OR: [{ endedAt: null }, { endedAt: { gt: at } }],
      ...(opts.liveProfilesOnly ? { expertProfile: { deletedAt: null } } : {}),
    },
    select: TEAM_MEMBER_SELECT,
    orderBy: [{ acceptedAt: "asc" }, { id: "asc" }],
  });
  return rows.map(toTeamMember);
}
