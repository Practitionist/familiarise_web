// One plan, its organisation's members and its team, held in memory behind the
// Prisma calls the collaboration viewer and the plan-team reader make.

import { isDeepStrictEqual } from "node:util";

import { vi } from "vitest";
export type WorldMembership = {
  userId: string;
  organizationId: string;
  expertProfileId: string | null;
  status: string;
  role: string;
  persona: string | null;
};

/** A collaborator in the shape the view select returns. */
export type WorldTeamRow = {
  id: string;
  role: string;
  tier: string;
  status: string;
  revenueShareBps: number;
  createdAt: Date;
  updatedAt: Date;
  acceptedAt: Date | null;
  expertProfile: {
    id: string;
    userId: string;
    user: { name: string; image: null };
  };
};

type WorldPlan = {
  expertProfileId: string | null;
  organizationId: string | null;
  archivedAt: Date | null;
  organization: { status: string } | null;
};

type RowWhere = {
  id?: string;
  expertProfileId?: string;
  status?: { in?: string[]; notIn?: string[] };
};

export const SENT_AT = new Date("2027-01-01T00:00:00Z");

/** The users that have an expert profile; any other user id has none. */
export const PROFILE_OF: Record<string, string> = {
  "u-owner": "cp-owner",
  "u-presenter": "cp-presenter",
  "u-crew": "cp-crew",
  "u-invitee": "cp-invitee",
  "u-left": "cp-left",
  "u-expert": "cp-expert",
};

export const teamRow = (
  who: string,
  status: string,
  role: string,
  revenueShareBps: number,
): WorldTeamRow => ({
  id: `c-${who}`,
  role,
  tier: role === "CO_HOST" || role === "CO_INSTRUCTOR" ? "PRESENTER" : "CREW",
  status,
  revenueShareBps,
  createdAt: SENT_AT,
  updatedAt: SENT_AT,
  acceptedAt: status === "ACCEPTED" ? SENT_AT : null,
  expertProfile: {
    id: `cp-${who}`,
    userId: `u-${who}`,
    user: { name: who, image: null },
  },
});

export const personalPlan = (): WorldPlan => ({
  expertProfileId: "cp-owner",
  organizationId: null,
  archivedAt: null,
  organization: null,
});

export const orgPlan = (
  status = "ACTIVE",
  owner: string | null = "cp-owner",
): WorldPlan => ({
  expertProfileId: owner,
  organizationId: "org-1",
  archivedAt: null,
  organization: { status },
});

/** `role` is a rung, or EXPERT / LEARNER for a MEMBER with that persona. */
export const member = (
  userId: string,
  role: string,
  status = "ACTIVE",
): WorldMembership => {
  const persona = role === "EXPERT" || role === "LEARNER" ? role : null;
  return {
    userId,
    organizationId: "org-1",
    expertProfileId: PROFILE_OF[userId] ?? null,
    status,
    role: persona ? "MEMBER" : role,
    persona,
  };
};

/**
 * Plan `plan-1`, owned by `u-owner`, with a presenter, a crew member, an
 * invitee and someone who left. `reset` restores exactly that.
 */
export function collaborationWorld() {
  const world = {
    plan: null as WorldPlan | null,
    memberships: [] as WorldMembership[],
    rows: [] as WorldTeamRow[],
  };
  const reset = () => {
    world.plan = personalPlan();
    world.memberships = [];
    world.rows = [
      teamRow("presenter", "ACCEPTED", "CO_HOST", 3000),
      teamRow("crew", "ACCEPTED", "MODERATOR", 1000),
      teamRow("invitee", "PENDING", "TECHNICAL_SUPPORT", 500),
      teamRow("left", "WITHDRAWN", "GUEST_SPEAKER", 700),
    ];
  };
  reset();

  const rowsWhere = ({ where }: { where: RowWhere }) =>
    world.rows.filter(
      (r) =>
        (where.status?.in === undefined ||
          where.status.in.includes(r.status)) &&
        !where.status?.notIn?.includes(r.status) &&
        (where.id === undefined || r.id === where.id) &&
        (where.expertProfileId === undefined ||
          r.expertProfile.id === where.expertProfileId),
    );
  const findPlan = vi.fn(async ({ where }: { where: { id: string } }) =>
    where.id === "plan-1" ? world.plan : null,
  );
  const db = {
    webinarPlan: { findUnique: findPlan },
    classPlan: { findUnique: findPlan },
    expertProfile: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string } }) =>
        PROFILE_OF[where.userId] ? { id: PROFILE_OF[where.userId] } : null,
      ),
    },
    orgMembership: {
      count: vi.fn(
        async ({ where }: { where: Partial<WorldMembership> }) =>
          world.memberships.filter((m) =>
            Object.entries(where).every(
              // The rule for a guest names the member through their user's profile.
              ([key, value]) =>
                key === "user"
                  ? isDeepStrictEqual(value, {
                      expertProfile: { id: m.expertProfileId },
                    })
                  : m[key as keyof WorldMembership] === value,
            ),
          ).length,
      ),
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { userId_organizationId: Partial<WorldMembership> };
        }) =>
          world.memberships.find(
            (m) =>
              m.userId === where.userId_organizationId.userId &&
              m.organizationId === where.userId_organizationId.organizationId,
          ) ?? null,
      ),
    },
    collaborator: {
      findFirst: vi.fn(
        async (query: { where: RowWhere }) => rowsWhere(query)[0] ?? null,
      ),
      findMany: vi.fn(async (query: { where: RowWhere }) => rowsWhere(query)),
    },
  };
  return { world, db, reset };
}
