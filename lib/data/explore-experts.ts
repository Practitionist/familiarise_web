import { SOLD_SESSIONS_HELD_WHERE } from "@/lib/booking/extra-sessions";
import { unstable_cache } from "next/cache";
import prisma from "@/lib/prisma";
import { runBounded } from "@/lib/db/bounded";
import { Prisma } from "@prisma/client";
import type { IExpertCardData } from "@/types/expert";
import {
  publicReviewSelect,
  sanitisePublicReviews,
} from "@/lib/data/review-public";
import { deriveDirectoryRating } from "@/lib/data/public-stats";
import { oneOnOnePlanDiscoverableWhere } from "@/lib/api/plans/visibility";
import { PERSON_SCORE_ORDER } from "@/lib/reviews-display";
import {
  PUBLIC_REVIEW_WHERE,
  publicExpertReviewsWhere,
} from "@/lib/reviews-plan";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/**
 * Server-side data access for the explore experts page.
 *
 * Exports two flavors of each function:
 *  - Raw (e.g. fetchExpertsMetadata) — pure Prisma, no cache. Used by API routes.
 *  - Cached (e.g. getExpertsMetadata) — unstable_cache wrapper (cross-request Next
 *    data cache, #932). Used by Server Components.
 */

/**
 * Shared include shape for expert list queries.
 *
 * Typed via `satisfies Prisma.ExpertProfileInclude` so Prisma's
 * generated types validate the shape at compile time — the returned
 * rows are then automatically narrow-typed with all the nested relations
 * (user, domain, subDomains, tags, reviews, mentorshipPlans) without
 * requiring `as const` or runtime narrowing at the caller.
 */
export const expertListInclude = {
  user: {
    select: {
      id: true,
      name: true,
      image: true,
      profileDisplayImage: true,
      workExperiences: {
        select: {
          title: true,
          company: true,
          companyDomain: true,
          isCurrent: true,
        },
        orderBy: [{ isCurrent: "desc" }, { startDate: "desc" }],
        take: 3,
      },
    },
  },
  domain: { select: { id: true, name: true } },
  subDomains: { select: { id: true, name: true } },
  tags: { select: { id: true, name: true } },
  // Newest-first: the drawer labels this a "recent sample", so order before
  // truncating — without it any 10 ratings could stand in for the latest.
  reviews: {
    where: publicExpertReviewsWhere({ deletedAt: null }),
    orderBy: { createdAt: "desc" },
    select: { rating: true },
    take: 10,
  },
  // 1:1 consultation plans — cheapest-first headline for the drawer only.
  // Mirrors mentorshipPlans (take 5, same discovery filter) so the listing
  // treats both rails identically; the drawer renders one summary line.
  // #1527 Q4 — drafts, archived and ORG_ONLY plans are not on the card.
  consultationPlans: {
    where: oneOnOnePlanDiscoverableWhere(),
    select: {
      id: true,
      title: true,
      pricePaise: true,
      durationInHours: true,
    },
    // Cheapest-first: the drawer prints "starts from" off the taken rows, so
    // the take must hold the catalogue minimum, not an arbitrary five.
    orderBy: { pricePaise: "asc" },
    take: 5,
  },
  mentorshipPlans: {
    where: oneOnOnePlanDiscoverableWhere(),
    select: {
      id: true,
      title: true,
      pricePaise: true,
      durationInWeeks: true,
      durationInMonths: true,
      sessionsPerWeek: true,
      emailSupport: true,
      totalSessions: true,
      // Drive the card's Trial CTA from real data instead of showing it
      // unconditionally — a plan with no trial had a button that dead-ended.
      trialEnabled: true,
      trialPricePaise: true,
    },
    // Cheapest-first like consultationPlans: card/drawer "starts from" and
    // trial headlines must see the catalogue minimum, not an arbitrary five.
    orderBy: { pricePaise: "asc" },
    take: 5,
  },
} satisfies Prisma.ExpertProfileInclude;

// Separate include for org membership.
//
// Arch 4-Modified shape: an expert belongs to an org via `OrgMembership`
// (relation name "ExpertMembership"). "Expert" in the org context
// is `OrgMembership.persona = EXPERT`, and a hosting org is `Organization.canHost=true`.
//
// Typed via `satisfies` so Prisma's generated include types validate the
// filter at compile time (no `as const` string-literal narrowing needed).
export const orgMembershipInclude = {
  orgMemberships: {
    where: {
      persona: "EXPERT",
      status: "ACTIVE",
      organization: {
        canHost: true,
        status: "ACTIVE",
        // The badge deep-links to /explore/enterprise/organisations/{slug},
        // which only serves opted-in, non-deleted orgs — without these the card
        // rendered a link straight to a 404. #781 §B soft-deletes orgs rather
        // than removing them, so ACTIVE alone doesn't exclude them.
        isPublic: true,
        deletedAt: null,
      },
    },
    orderBy: { createdAt: "asc" },
    select: {
      organization: {
        select: {
          name: true,
          slug: true,
          // `kind: true` deliberately NOT selected: the column lands via db
          // push after this PR merges, and this include runs at build time
          // (getCuratedExperts prerenders /explore/experts) where the column
          // may not exist yet — selecting it fails the build with P2022.
          // Re-add once the column is live; toExpertCard already reads it
          // defensively.
          brandingProfile: { select: { logo: true } },
        },
      },
    },
    take: 1,
  },
} satisfies Prisma.ExpertProfileInclude;

// Merged include for the public card-shaped reads (explore list route + curated
// rows). Returning the raw row would carry the expert's statutory PII scalars
// (residency/MSME/Udyam, ...) — so EVERY caller
// must project through `toExpertCard`, never spread the row. (#945)
export const expertCardInclude = {
  ...expertListInclude,
  ...orgMembershipInclude,
} satisfies Prisma.ExpertProfileInclude;

// Derived from the EXTENDED prisma delegate via Prisma.Result, NOT a vanilla
// GetPayload: the money result-extension (lib/prisma.ts) changes the payload type,
// so GetPayload wouldn't match what the extended findMany actually returns.
type ExpertCardRow = Prisma.Result<
  typeof prisma.expertProfile,
  { include: typeof expertCardInclude },
  "findMany"
>[number];

/**
 * Project an expert row to the PUBLIC card shape. This is an explicit
 * allowlist on purpose: the row carries India statutory PII (PAN, bank/SWIFT,
 * TDS, residency, MSME) that must NEVER reach a public response or the
 * Server→Client boundary. Add a field here only if a card actually renders it.
 */
export function toExpertCard(row: ExpertCardRow): IExpertCardData {
  const { orgMemberships: memberships, ...c } = row;
  const firstOrg = memberships[0]?.organization ?? null;
  // The published score and its distinct reviewers; NULL renders as "not enough ratings yet", never 0.0.
  return {
    id: c.id,
    rating: c.publishedRating,
    reviewCount: c.ratedReviewerCount,
    headline: c.headline,
    experience: c.experience,
    description: c.description,
    createdAt: c.createdAt,
    isVerified: c.isVerified,
    languages: c.languages,
    user: c.user,
    domain: c.domain,
    subDomains: c.subDomains,
    tags: c.tags,
    reviews: c.reviews,
    consultationPlans: c.consultationPlans.map((p) => ({
      id: p.id,
      title: p.title,
      // BigInt (paise) → Number for serialization; fits Number.MAX_SAFE_INTEGER.
      pricePaise: Number(p.pricePaise),
      currency: SETTLEMENT_CURRENCY,
      durationInHours: p.durationInHours,
    })),
    mentorshipPlans: c.mentorshipPlans.map((p) => ({
      id: p.id,
      title: p.title,
      // BigInt (paise) → Number for serialization; fits Number.MAX_SAFE_INTEGER.
      pricePaise: Number(p.pricePaise),
      currency: SETTLEMENT_CURRENCY,
      durationInWeeks: p.durationInWeeks,
      durationInMonths: p.durationInMonths,
      sessionsPerWeek: p.sessionsPerWeek,
      emailSupport: p.emailSupport,
      totalSessions: p.totalSessions,
      trialEnabled: p.trialEnabled,
      // BigInt (paise) → Number, same as `pricePaise` above.
      trialPricePaise: Number(p.trialPricePaise),
    })),
    organizationBadge: firstOrg
      ? {
          name: firstOrg.name,
          slug: firstOrg.slug,
          logo: firstOrg.brandingProfile?.logo ?? null,
          kind:
            (
              firstOrg as {
                kind?: "AGENCY" | "ENTERPRISE" | "SOLO_PRACTICE" | null;
              }
            ).kind ?? null,
        }
      : null,
    isIndependent: c.isIndependent,
  };
}

// Shared sort → orderBy for the experts list (the API route + the cached
// default page below). Unknown/absent sort falls back to name A→Z.
export function orderByForSort(
  sort: string,
):
  | Prisma.ExpertProfileOrderByWithRelationInput
  | Prisma.ExpertProfileOrderByWithRelationInput[] {
  switch (sort) {
    case "nameDesc":
      return { user: { name: "desc" } };
    case "reviewCount":
      // The number the card prints is the distinct reviewer count, so the order and the number agree.
      return [{ ratedReviewerCount: "desc" }, { createdAt: "desc" }];
    case "trending":
      // "Recently reviewed": the newest counted review's creation time, never the last recompute.
      return [
        { lastCountedReviewAt: { sort: "desc", nulls: "last" } },
        { ratedReviewerCount: "desc" },
      ];
    case "rating":
      // The card's own score, nulls last, then its reviewer count.
      return [...PERSON_SCORE_ORDER];
    case "newest":
      return { createdAt: "desc" };
    case "nameAsc":
      return { user: { name: "asc" } };
    case "recommended":
    default:
      // Best-rated first, then the most reviewers, then the newest, so unrated experts do not sink in arbitrary order.
      return [...PERSON_SCORE_ORDER, { createdAt: "desc" }];
  }
}

// ---------------------------------------------------------------------------
// Experts metadata (filters, domain grid, language list)
// ---------------------------------------------------------------------------

/** Raw function — importable by API routes (no React.cache). */
export async function fetchExpertsMetadata() {
  const [
    domainsWithSubs,
    totalExperts,
    independentCount,
    agencyCount,
    ratedProfiles,
    completedSessions,
    languageRows,
    companyRows,
  ] = await runBounded([
    // Domains with subdomains, tags and verified-expert counts in one join read.
    () =>
      prisma.expertiseDomain.findMany({
        relationLoadStrategy: "join",
        select: {
          id: true,
          name: true,
          subDomains: { select: { id: true, name: true, domainId: true } },
          tags: { select: { id: true, name: true, domainId: true } },
          _count: {
            select: {
              expertProfiles: {
                where: { verificationStatus: "VERIFIED", deletedAt: null },
              },
            },
          },
        },
      }),
    // Expert metadata (counts, domain breakdown, avg rating, sessions);
    // soft-deleted profiles leave public surfaces.
    () =>
      prisma.expertProfile.count({
        where: { verificationStatus: "VERIFIED", deletedAt: null },
      }),
    () =>
      prisma.expertProfile.count({
        where: {
          verificationStatus: "VERIFIED",
          deletedAt: null,
          isIndependent: true,
        },
      }),
    () =>
      prisma.expertProfile.count({
        where: {
          verificationStatus: "VERIFIED",
          deletedAt: null,
          isIndependent: false,
        },
      }),
    // The published scores only (NULL below the gate); `deriveDirectoryRating` weights them.
    () =>
      prisma.expertProfile.findMany({
        where: {
          verificationStatus: "VERIFIED",
          deletedAt: null,
          publishedRating: { not: null },
        },
        select: { publishedRating: true, ratedReviewerCount: true },
      }),
    // Meetings actually held. The unit is the SLOT: an Appointment carries no
    // status of its own and a mentorship spans many meetings. UNVERIFIED
    // (past, no meeting record) is excluded: "may have happened" is not a claim.
    () =>
      prisma.appointmentOccurrence.count({
        where: SOLD_SESSIONS_HELD_WHERE,
      }),
    // Available languages — distinct across verified experts. ORM read + JS
    // dedupe (no raw SQL): pull the verified profiles' `languages` arrays and
    // flatten/unique/sort in app code. The verified-expert set is small enough
    // that this is cheaper than it looks and avoids a Postgres `unnest`.
    () =>
      prisma.expertProfile.findMany({
        where: { verificationStatus: "VERIFIED", deletedAt: null },
        select: { languages: true },
      }),
    // Available companies (from verified experts' work experiences)
    () =>
      prisma.workExperience.findMany({
        where: {
          company: { not: "" },
          user: {
            expertProfile: {
              verificationStatus: "VERIFIED",
              deletedAt: null,
            },
          },
        },
        select: { company: true },
        distinct: ["company"],
        orderBy: { company: "asc" },
      }),
  ] as const);
  const availableLanguages = Array.from(
    new Set(languageRows.flatMap((r) => r.languages)),
  )
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  const availableCompanies = companyRows.map((r) => r.company);

  const expertMetadata = {
    totalExperts,
    affiliationCounts: {
      all: totalExperts,
      independent: independentCount,
      agency: agencyCount,
    },
    expertsByDomain: domainsWithSubs.map((d) => ({
      id: d.id,
      name: d.name,
      expertCount: d._count.expertProfiles,
    })),
    ...deriveDirectoryRating(
      ratedProfiles.map((p) => ({
        publishedRating: p.publishedRating,
        reviewCount: p.ratedReviewerCount,
      })),
    ),
    completedSessions,
  };

  return {
    domains: domainsWithSubs.map((d) => ({ id: d.id, name: d.name })),
    subdomains: domainsWithSubs.flatMap((d) =>
      d.subDomains.map((sd) => ({
        id: sd.id,
        name: sd.name,
        domainId: sd.domainId,
      })),
    ),
    tags: domainsWithSubs.flatMap((d) => d.tags),
    expertMetadata,
    availableLanguages,
    availableCompanies,
  };
}

// Cross-request cached wrapper for Server Components: the filter metadata
// (domains, tags, counts) changes slowly, so serve it from the Next data cache
// rather than opening a cross-region pooled connection per request (#932).
export const getExpertsMetadata = unstable_cache(
  fetchExpertsMetadata,
  ["experts-metadata"],
  { revalidate: 300, tags: ["experts"] },
);

export type ExpertsMetadata = Awaited<ReturnType<typeof fetchExpertsMetadata>>;

// ---------------------------------------------------------------------------
// Curated experts (Featured / Trending / Newest rows)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Recent reviews (for testimonial sections)
// ---------------------------------------------------------------------------

// `limit` must be an explicit arg of the cached fn (not a default) — unstable_cache
// keys on the args passed, so getRecentReviews() and getRecentReviews(6) would
// otherwise create two entries for the same data. The default lives on the wrapper.
const getCachedRecentReviews = unstable_cache(
  async (limit: number) => {
    const rows = await prisma.expertReview.findMany({
      relationLoadStrategy: "join",
      // #781 §B — soft-deleted profiles leave public surfaces
      // #693 — moderation-removed reviews leave public surfaces too
      where: {
        rating: { gte: 4 },
        deletedAt: null,
        expertProfile: { deletedAt: null },
        AND: [PUBLIC_REVIEW_WHERE],
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      // #1300 — the allowlist, not a bare `include`. This one was the worst of the
      // three: `expertProfile: { include: … }` returned every ExpertProfile
      // scalar, so the statutory-PII columns `expertPublicScalars` exists to
      // keep out of a public payload (#946) were being fetched and cached too.
      select: publicReviewSelect,
    });
    return sanitisePublicReviews(rows);
  },
  ["recent-reviews", "v4"],
  { revalidate: 120, tags: ["reviews"] },
);

/** Recent high-quality reviews for social-proof sections (public landing). Cached
 *  cross-request — testimonials change slowly and staleness is invisible. (#932) */
export const getRecentReviews = (limit: number = 6) =>
  getCachedRecentReviews(limit);

// ---------------------------------------------------------------------------
// Curated experts (Featured / Trending / Newest rows)
// ---------------------------------------------------------------------------

// Cross-request cached: each (sort, limit) pair is keyed separately by
// unstable_cache, so the three curated rows share one cache entry apiece instead
// of re-querying the pooler on every explore load (#932).
//
// 300 to match /explore/experts' route-level revalidate rather than undercut it:
// Next takes the minimum of the segment interval and every data cache entry read
// during the render, so the old 120 was silently capping that page's ISR window.
export type CuratedAffiliation = "independent" | "agency" | null;

export function affiliationWhere(
  affiliationType: CuratedAffiliation,
  orgSlug?: string | null,
): Prisma.ExpertProfileWhereInput {
  const conditions: Prisma.ExpertProfileWhereInput[] = [];
  if (affiliationType === "independent")
    conditions.push({ isIndependent: true });
  else if (affiliationType === "agency")
    conditions.push({ isIndependent: false });
  // Single-org drill-down, with the same public-org constraints as
  // orgMembershipInclude.
  if (orgSlug) {
    conditions.push({
      orgMemberships: {
        some: {
          persona: "EXPERT",
          status: "ACTIVE",
          organization: {
            slug: orgSlug,
            canHost: true,
            status: "ACTIVE",
            isPublic: true,
            deletedAt: null,
          },
        },
      },
    });
  }
  return conditions.length > 0 ? { AND: conditions } : {};
}

// The "v7" key part of the card caches below must change whenever the cached card shape
// changes: the Data Cache outlives deploys, and the body text that Next also hashes does not
// see a change inside a shared select. The "reviews" tag is there because the card's star sample
// leaves out organisation-only plans, so a plan write refreshes it.
export const getCuratedExperts = unstable_cache(
  async (
    sort: "rating" | "trending" | "newest",
    limit: number = 8,
    affiliationType: CuratedAffiliation = null,
  ) => {
    const rows = await prisma.expertProfile.findMany({
      // #781 §B — soft-deleted profiles leave public surfaces
      where: {
        AND: [
          { verificationStatus: "VERIFIED", deletedAt: null },
          affiliationWhere(affiliationType),
        ],
      },
      relationLoadStrategy: "join",
      orderBy: orderByForSort(sort),
      take: limit,
      include: expertCardInclude,
    });
    // Project through the allowlist — never spread the row (statutory PII
    // must not cross the Server→Client boundary).
    return rows.map(toExpertCard);
  },
  ["curated-experts", "v7"],
  { revalidate: 300, tags: ["experts", "reviews"] },
);

// Cached default experts page — the explore landing's most common read
// (unfiltered, verified, page 1). Keyed per (sort, limit) so the handful of
// default sort/limit combos each get one short-lived entry, served from the Next
// data cache instead of opening a cross-region pooled connection on every load.
// Tagged "experts" (same as getCuratedExperts) so it is cleared by the
// revalidateTag("experts") that expert verify/edit/delete now fires via
// purgeExpertSurfaces (lib/data/public-cache.ts); the 60s revalidate is the
// backstop. (#945 — pairs with the route's no-store fail-open; #932 caching.)
/** Top-rated verified experts in one field, for its category page. */
export const getTopExpertsInDomain = unstable_cache(
  async (domainId: string, limit: number = 12) => {
    const rows = await prisma.expertProfile.findMany({
      where: { verificationStatus: "VERIFIED", deletedAt: null, domainId },
      relationLoadStrategy: "join",
      orderBy: orderByForSort("rating"),
      take: limit,
      include: expertCardInclude,
    });
    return rows.map(toExpertCard);
  },
  ["top-experts-in-domain", "v7"],
  { revalidate: 300, tags: ["experts", "reviews"] },
);

/** Top-rated verified experts who carry at least one of the tags. */
export const getExpertsByTags = unstable_cache(
  async (tagNames: string[], limit: number) => {
    const rows = await prisma.expertProfile.findMany({
      where: {
        verificationStatus: "VERIFIED",
        deletedAt: null,
        tags: { some: { name: { in: tagNames } } },
      },
      relationLoadStrategy: "join",
      orderBy: orderByForSort("rating"),
      take: limit,
      include: expertCardInclude,
    });
    return rows.map(toExpertCard);
  },
  ["experts-by-tags", "v7"],
  { revalidate: 300, tags: ["experts", "reviews"] },
);

export const getDefaultExpertsPage = unstable_cache(
  async (
    sort: string,
    limit: number,
    affiliationType: CuratedAffiliation = null,
  ) => {
    const where: Prisma.ExpertProfileWhereInput = {
      AND: [
        { verificationStatus: "VERIFIED", deletedAt: null },
        affiliationWhere(affiliationType),
      ],
    };
    const [rows, total] = await Promise.all([
      prisma.expertProfile.findMany({
        relationLoadStrategy: "join",
        where,
        orderBy: orderByForSort(sort),
        take: limit,
        include: expertCardInclude,
      }),
      prisma.expertProfile.count({ where }),
    ]);
    return {
      data: rows.map(toExpertCard),
      meta: { total, page: 1, limit, totalPages: Math.ceil(total / limit) },
    };
  },
  ["default-experts-page", "v7"],
  // Matches the 5-minute window of /explore/experts, which reads it: a shorter one would shorten the page's.
  { revalidate: 300, tags: ["experts", "reviews"] },
);
