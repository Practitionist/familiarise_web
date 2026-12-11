import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import type { UserProfileIds } from "@/types/user";

const profileIncludes = {
  expertProfile: {
    select: {
      id: true,
      description: true,
      experience: true,
      domainId: true,
      // New fields
      headline: true,
      websiteUrl: true,
      twitterUrl: true,
      githubUrl: true,
      videoIntroUrl: true,
      languages: true,
      toolsAndTechnologies: true,
      mentoringStyle: true,
      offeringFormats: true,
      profileCompletionPercentage: true,
      isVerified: true,
      learnersHelpedCount: true,
    },
  },
  learnerProfile: {
    select: {
      id: true,
      aboutMe: true,
      preferredLanguage: true,
      goals: true,
      careerStage: true,
      skillsToDevelop: true,
      budgetPreference: true,
    },
  },
  staffProfile: {
    select: {
      id: true,
      department: true,
      position: true,
    },
  },
  adminProfile: {
    select: {
      id: true,
      notes: true,
    },
  },
  orgWorkspaceProfile: { select: { id: true } },
} satisfies Prisma.UserInclude;

type ProfileRows = {
  [K in keyof typeof profileIncludes]: { id: string } | null;
};

/** The five profile ids as flat keys, read from the profile rows. */
function withProfileIds<T extends ProfileRows>(row: T): T & UserProfileIds {
  return {
    ...row,
    expertProfileId: row.expertProfile?.id ?? null,
    learnerProfileId: row.learnerProfile?.id ?? null,
    staffProfileId: row.staffProfile?.id ?? null,
    adminProfileId: row.adminProfile?.id ?? null,
    orgWorkspaceProfileId: row.orgWorkspaceProfile?.id ?? null,
  };
}

/**
 * The logged-in user's own record, as GET /api/user/[id] serves it.
 *
 * Extracted from GET /api/user/[id] so the server layout can PREFETCH it. The
 * consultant dashboard layout is a client component that returns
 * `DashboardShellSkeleton` instead of `children` while its queries are
 * loading — always true during SSR — so no dashboard markup reached the HTML
 * at all (measured on #1103: no `<h1`, no nav, FCP ~6s). Hydrating this query
 * is enough to open that gate, because the guard is
 * `(...loading) && !consultantData && !userDetails`.
 *
 * Deliberately NOT the consultant-details query, which carries public/private
 * access levels, #726 plan-visibility filtering and PII narrowing — replicating
 * that for a prefetch is how #946 happened. This one is the viewer's own row.
 *
 * Callers MUST authorize first: the route checks `session.user.id === id ||
 * ADMIN`, and the layout only ever asks for the session user's own id.
 */
export async function getUserDetails(id: string) {
  const row = await prisma.user.findUnique({
    where: { id: id },
    include: {
      // Professional background at User level
      workExperiences: {
        orderBy: [{ isCurrent: "desc" }, { startDate: "desc" }],
      },
      educations: {
        orderBy: { endYear: "desc" },
      },
      certifications: {
        orderBy: { issueDate: "desc" },
      },
      ...profileIncludes,
    },
    relationLoadStrategy: "join",
  });
  return row && withProfileIds(row);
}

/**
 * The dashboard layout's seed of the same row, without the résumé lists: the
 * shell and sidebar read only user scalars and profile ids, and the settings
 * pages load work history, education and certifications under their own keys.
 */
export async function getShellUserDetails(id: string) {
  const row = await prisma.user.findUnique({
    where: { id },
    include: profileIncludes,
    relationLoadStrategy: "join",
  });
  return row && withProfileIds(row);
}
