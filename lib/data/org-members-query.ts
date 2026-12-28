/**
 * #1527 — the members roster's filter, sort and page window, shared by
 * GET /api/organizations/[orgId]/members and the Members page's SSR prefetch.
 * Pure (no prisma client) so it is testable on its own.
 */

import type { OrgRole, Persona, Prisma } from "@prisma/client";
import {
  isPublicExpertProfile,
  publicProfileFacts,
} from "@/lib/profiles/public-profile";
import {
  MEMBER_LIST_STATUSES,
  type MembersListQuery,
} from "@/schemas/organizations";

const BY_NAME = (dir: Prisma.SortOrder) => ({ user: { name: dir } });

// A unique tiebreaker keeps pages stable when names or dates repeat.
const ORDER: Record<
  MembersListQuery["sort"],
  (dir: Prisma.SortOrder) => Prisma.OrgMembershipOrderByWithRelationInput[]
> = {
  name: (dir) => [BY_NAME(dir), { id: "asc" }],
  role: (dir) => [{ role: dir }, BY_NAME("asc"), { id: "asc" }],
  joined: (dir) => [{ createdAt: dir }, { id: "asc" }],
};

export function buildOrgMembersQuery(orgId: string, query: MembersListQuery) {
  // ERASED is server-enforced out: an absent status means every listed one.
  const scope: Prisma.OrgMembershipWhereInput = {
    organizationId: orgId,
    status: { in: query.status ?? [...MEMBER_LIST_STATUSES] },
    ...(query.departmentLabel && { departmentLabel: query.departmentLabel }),
  };
  const where: Prisma.OrgMembershipWhereInput = {
    ...scope,
    ...(query.role && { role: { in: query.role } }),
    ...(query.persona && { persona: { in: query.persona } }),
    ...(query.q && {
      user: {
        OR: [
          { name: { contains: query.q, mode: "insensitive" } },
          { email: { contains: query.q, mode: "insensitive" } },
        ],
      },
    }),
  };
  return {
    where,
    // The role and persona chips count under the status filter only, so
    // picking a chip or typing a search never hides the other chips.
    countsWhere: scope,
    orderBy: ORDER[query.sort](query.dir),
    skip: (query.page - 1) * query.perPage,
    take: query.perPage,
  };
}

/** The departments in use among the listed memberships, one row each. */
export const departmentsQuery = (orgId: string) =>
  ({
    where: {
      organizationId: orgId,
      status: { in: [...MEMBER_LIST_STATUSES] },
      departmentLabel: { not: null },
    },
    distinct: ["departmentLabel"],
    relationLoadStrategy: "join",
    orderBy: { departmentLabel: "asc" },
    select: { departmentLabel: true },
  }) satisfies Prisma.OrgMembershipFindManyArgs;

export const departmentNames = (
  rows: { departmentLabel: string | null }[] | undefined,
) =>
  (rows ?? []).flatMap((r) => (r.departmentLabel ? [r.departmentLabel] : []));

/** What an EXPERT row shows under the name (headline, published score and its reviewers, verified), in the page's one read. */
export const MEMBER_EXPERT_SELECT = {
  id: true,
  headline: true,
  publishedRating: true,
  ratedReviewerCount: true,
  ...publicProfileFacts,
} satisfies Prisma.ExpertProfileSelect;

type MemberExpertRow = Prisma.ExpertProfileGetPayload<{
  select: typeof MEMBER_EXPERT_SELECT;
}>;

/** The row the roster sends: whether the expert is verified, never the raw status. */
export function memberExpertOf(profile: MemberExpertRow | null) {
  if (!profile) return null;
  const { verificationStatus, deletedAt, ...shown } = profile;
  return {
    ...shown,
    isVerified: isPublicExpertProfile({ verificationStatus, deletedAt }),
  };
}

export function toRoleCounts(
  groups: { role: OrgRole; _count: { _all: number } }[],
): Partial<Record<OrgRole, number>> {
  return Object.fromEntries(groups.map((g) => [g.role, g._count._all]));
}

/** The persona chips' counts; rows with no persona are not a chip. */
export function toPersonaCounts(
  groups: { persona: Persona | null; _count: { _all: number } }[],
): Partial<Record<Persona, number>> {
  return Object.fromEntries(
    groups.flatMap((g) => (g.persona ? [[g.persona, g._count._all]] : [])),
  );
}
