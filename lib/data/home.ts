import { SOLD_SESSIONS_HELD_WHERE } from "@/lib/booking/extra-sessions";
import { unstable_cache } from "next/cache";
import prisma from "@/lib/prisma";
import { runBounded } from "@/lib/db/bounded";
import {
  publicReviewSelect,
  sanitisePublicReviews,
} from "@/lib/data/review-public";
import { PUBLIC_REVIEW_WHERE } from "@/lib/reviews-plan";
import { toPlain } from "@/lib/data/serialize";
import { deriveDirectoryRating } from "@/lib/data/public-stats";

/**
 * Server-side data access for the landing page.
 *
 * Wrapped in unstable_cache so the curated landing-page reads are served from the
 * Next data cache (cross-request, cross-instance on Netlify — the adapter backs the
 * handler with a regional blob store) instead of opening a cross-region pooled
 * connection on every request. Bounded staleness is fine for a marketing surface; the
 * consumers don't read the rows' Date fields, so cache serialization is safe (#932).
 *
 * Next caps a route's revalidate at the shortest window read while rendering it, and `/`
 * also reads the expert and upcoming-program lists, which last 5 minutes. Freshness
 * comes from the on-demand purges at the write sites, not from a short interval.
 */

/** A review with words of its own: a quote is never shown for one that has none. */
const WITH_TEXT = [
  { reviewDescription: { not: null } },
  { reviewDescription: { not: "" } },
];

/** Drops a review whose text is only spaces, which the query cannot tell from words. */
function quotable<T extends { reviewDescription: string | null }>(
  reviews: T[],
): T[] {
  return reviews.filter((r) => r.reviewDescription?.trim());
}

/** Selected reviews for the landing page: 4 stars and up with text, newest first; every review is on the expert's profile. */
export const getHomeReviews = unstable_cache(
  async () => {
    const reviews = await prisma.expertReview.findMany({
      relationLoadStrategy: "join",
      // #781 §B — soft-deleted profiles leave public surfaces
      // #693 — moderation-removed reviews leave public surfaces too
      where: {
        rating: { gte: 4 },
        deletedAt: null,
        expertProfile: { deletedAt: null },
        AND: [...WITH_TEXT, PUBLIC_REVIEW_WHERE],
      },
      take: 20,
      // #1300 — the allowlist, not a bare `include`: these rows are cached for an
      // hour and serialised into the landing page's RSC payload for every
      // anonymous visitor, which is the widest audience any review read has.
      select: publicReviewSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return toPlain(sanitisePublicReviews(quotable(reviews)));
  },
  ["home-reviews", "v6"],
  { revalidate: 3600, tags: ["reviews", "home"] },
);

/** Selected reviews for the auth side panel: 4 stars and up with text, newest first. */
export const getFeaturedReviews = unstable_cache(
  async () => {
    const reviews = await prisma.expertReview.findMany({
      relationLoadStrategy: "join",
      where: {
        rating: { gte: 4 },
        deletedAt: null,
        expertProfile: { deletedAt: null },
        AND: [...WITH_TEXT, PUBLIC_REVIEW_WHERE],
      },
      take: 5,
      select: publicReviewSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return toPlain(sanitisePublicReviews(quotable(reviews)));
  },
  ["featured-reviews", "v4"],
  { revalidate: 3600, tags: ["reviews"] },
);

/**
 * The real figures behind the landing hero and the category cards (#1490).
 *
 * This is deliberately its OWN loader rather than a call to
 * `getExpertsMetadata`, for two independent reasons. The first is the window:
 * that loader is cached for 5 minutes to match /explore/experts, and Next
 * resolves a route's revalidate to the minimum of its segment value and every
 * data cache entry read during the render, so reading it here would silently
 * cut this page's 1-hour ISR interval to five minutes — on the surface where
 * LCP matters most. Rather than shorten `/`, the same counts are cached here at
 * 3600 to match the segment, exactly as every sibling loader in this file
 * already does. The second is weight: that loader also reads domains, tags,
 * languages and companies for the explore filters, none of which the landing
 * renders.
 *
 * Tagged "experts" so the existing purgeExpertSurfaces() call at the
 * verify/edit/delete write sites clears it on demand; the interval is a
 * backstop, not the SLA.
 */
export const getHomeStats = unstable_cache(
  async () => {
    const [totalExperts, ratedProfiles, completedSessions, byDomain] =
      await runBounded([
        // #781 §B — soft-deleted profiles leave public surfaces.
        () =>
          prisma.expertProfile.count({
            where: { verificationStatus: "VERIFIED", deletedAt: null },
          }),
        // The published scores, weighted by reviewers in the shared `deriveDirectoryRating`.
        () =>
          prisma.expertProfile.findMany({
            where: {
              verificationStatus: "VERIFIED",
              deletedAt: null,
              publishedRating: { not: null },
            },
            select: { publishedRating: true, ratedReviewerCount: true },
          }),
        // Meetings actually held. The unit is the SLOT: an Appointment carries
        // no status of its own and a mentorship spans many meetings.
        () =>
          prisma.appointmentOccurrence.count({
            where: SOLD_SESSIONS_HELD_WHERE,
          }),
        () =>
          prisma.expertiseDomain.findMany({
            relationLoadStrategy: "join",
            select: {
              name: true,
              _count: {
                select: {
                  expertProfiles: {
                    where: { verificationStatus: "VERIFIED", deletedAt: null },
                  },
                },
              },
            },
          }),
      ] as const);

    return {
      totalExperts,
      ...deriveDirectoryRating(
        ratedProfiles.map((p) => ({
          publishedRating: p.publishedRating,
          reviewCount: p.ratedReviewerCount,
        })),
      ),
      completedSessions,
      // Keyed lowercase so the hardcoded category labels can look themselves up
      // without depending on how a domain happens to be capitalised.
      expertsByDomain: Object.fromEntries(
        byDomain.map((d) => [d.name.toLowerCase(), d._count.expertProfiles]),
      ) as Record<string, number>,
    };
  },
  ["home-stats"],
  { revalidate: 3600, tags: ["experts", "home"] },
);
