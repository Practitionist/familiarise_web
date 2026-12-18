import { unstable_cache } from "next/cache";
import prisma from "@/lib/prisma";
import { runBounded } from "@/lib/db/bounded";
import {
  publicReviewSelect,
  sanitisePublicReviews,
} from "@/lib/data/review-public";
import {
  displayedScore,
  displayedScoreCount,
  PERSON_SCORE_ORDER,
} from "@/lib/reviews-display";
import { toPlain } from "@/lib/data/serialize";
import { oneOnOnePlanDiscoverableWhere } from "@/lib/api/plans/visibility";
import { consultantPublicScalars } from "@/lib/data/consultant-public";
import { deriveDirectoryRating } from "@/lib/data/public-stats";
import { fetchImagesFromSupabaseStorage } from "@/lib/supabase";

/**
 * Server-side data access for the landing page.
 *
 * Wrapped in unstable_cache so the curated landing-page reads are served from the
 * Next data cache (cross-request, cross-instance on Netlify — the adapter backs the
 * handler with a regional blob store) instead of opening a cross-region pooled
 * connection on every request. Bounded staleness is fine for a marketing surface; the
 * consumers don't read the rows' Date fields, so cache serialization is safe (#932).
 *
 * These windows are deliberately the SAME as `/`'s route-level revalidate. Next
 * resolves a route's revalidate to the minimum of its segment value and every data
 * cache entry read while rendering it, so a shorter window here would silently cap
 * the page's ISR interval — which is exactly why the landing page was regenerating
 * every 2 minutes while its own config asked for longer. Freshness comes from the
 * on-demand purges at the write sites, not from a short interval.
 */

// The "v3" key part must change whenever the cached card shape changes: the Data Cache outlives deploys.
export const getHomeExperts = unstable_cache(
  async () => {
    const consultants = await prisma.expertProfile.findMany({
      relationLoadStrategy: "join",
      // #781 §B — soft-deleted profiles leave public surfaces
      where: { verificationStatus: "VERIFIED", deletedAt: null },
      // Chosen by the same score the card shows — the raw mean picked ten by a
      // number the card then hid.
      orderBy: [...PERSON_SCORE_ORDER],
      take: 10,
      select: {
        ...consultantPublicScalars,
        user: {
          select: {
            id: true,
            name: true,
            image: true,
            profileDisplayImage: true,
          },
        },
        domain: { select: { id: true, name: true } },
        subDomains: { select: { id: true, name: true } },
        tags: { select: { id: true, name: true } },
        reviews: {
          where: { deletedAt: null },
          select: { rating: true },
          orderBy: { createdAt: "desc" },
          take: 10,
        },
        // #1527 Q4 — drafts, archived and ORG_ONLY plans are not on the card.
        mentorshipPlans: {
          where: oneOnOnePlanDiscoverableWhere(),
          select: {
            id: true,
            title: true,
            pricePaise: true,
            durationInMonths: true,
            sessionsPerWeek: true,
            emailSupport: true,
            totalSessions: true,
            // Same shape as lib/data/explore-experts.ts — both feed
            // IConsultantCardData, so both must carry the trial fields.
            trialEnabled: true,
            trialPricePaise: true,
          },
          // Cheapest-first like lib/data/explore-experts.ts, so the take of five is deterministic.
          orderBy: { pricePaise: "asc" },
          take: 5,
        },
      },
    });
    // price is already number at the JS boundary (#780 result extension);
    // toPlain strips the extension's inspect symbol so the rows can cross
    // the RSC boundary.
    //
    // #1300 — `rating` on a card means THE PUBLISHED 1:1 SCORE, no fallback
    // (#1566). NULL stays NULL: the card renders "not enough yet", never 0.0.
    return toPlain(
      consultants.map((c) => {
        const { score, track } = displayedScore(c);
        return {
          ...c,
          rating: score,
          reviewCount: displayedScoreCount(c, track),
        };
      }),
    );
  },
  ["home-experts", "v3"],
  { revalidate: 3600, tags: ["experts", "home"] },
);

/** Selected reviews for the landing page: 4 stars and up, newest first; every review is on the expert's profile. */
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
      },
      take: 20,
      // #1300 — the allowlist, not a bare `include`: these rows are cached for an
      // hour and serialised into the landing page's RSC payload for every
      // anonymous visitor, which is the widest audience any review read has.
      select: publicReviewSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return toPlain(sanitisePublicReviews(reviews));
  },
  ["home-reviews", "v3"],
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
        AND: [
          { reviewDescription: { not: null } },
          { reviewDescription: { not: "" } },
        ],
      },
      take: 5,
      select: publicReviewSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return toPlain(sanitisePublicReviews(reviews));
  },
  ["featured-reviews", "v3"],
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
    const [totalConsultants, ratedProfiles, completedSessions, byDomain] =
      await runBounded([
        // #781 §B — soft-deleted profiles leave public surfaces.
        () =>
          prisma.expertProfile.count({
            where: { verificationStatus: "VERIFIED", deletedAt: null },
          }),
        // The PUBLISHED 1:1 score, never the raw `rating` mean (0 on every
        // unreviewed profile). Weighted by rated clients in the shared
        // `deriveDirectoryRating`, which /explore/experts calls too (#1485).
        () =>
          prisma.expertProfile.findMany({
            where: {
              verificationStatus: "VERIFIED",
              deletedAt: null,
              publishedRatingOneToOne: { not: null },
            },
            select: {
              publishedRatingOneToOne: true,
              ratedClientsOneToOne: true,
            },
          }),
        // Meetings actually held. The unit is the SLOT: an Appointment carries
        // no status of its own and a subscription spans many meetings.
        () =>
          prisma.appointmentOccurrence.count({
            where: { completionStatus: "COMPLETED", deletedAt: null },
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
      totalConsultants,
      ...deriveDirectoryRating(
        ratedProfiles.map((p) => ({
          publishedRating: p.publishedRatingOneToOne,
          reviewCount: p.ratedClientsOneToOne,
        })),
      ),
      completedSessions,
      // Keyed lowercase so the hardcoded category labels can look themselves up
      // without depending on how a domain happens to be capitalised.
      consultantsByDomain: Object.fromEntries(
        byDomain.map((d) => [d.name.toLowerCase(), d._count.expertProfiles]),
      ) as Record<string, number>,
    };
  },
  ["home-stats"],
  { revalidate: 3600, tags: ["experts", "home"] },
);

export const getHomeImages = unstable_cache(
  async () => {
    const images = await fetchImagesFromSupabaseStorage(
      "assets",
      "images/landing-page",
    );
    return images || [];
  },
  ["home-images"],
  { revalidate: 3600, tags: ["home-images"] },
);
