import { cache } from "react";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import {
  eventPlanDiscoverableWhere,
  oneOnOnePlanDiscoverableWhere,
} from "@/lib/api/plans/visibility";
import { planClientsFull } from "@/lib/booking/plan-demand";
import {
  readPublicReviewSummary,
  readPublicReviewsPage,
  type PublicReviewSummary,
} from "@/lib/data/expert-reviews";
import { publicCertificationSelect } from "@/lib/data/expert-public";
import {
  PUBLIC_REVIEW_WHERE,
  publicExpertReviewsWhere,
} from "@/lib/reviews-plan";
import { isId } from "@/schemas/common/id";
import { liveCustomWindowWhere } from "@/lib/scheduling/past-windows";

/**
 * Server-side data access for the expert detail page.
 * Uses the public access pattern (verified only, public user fields).
 */

export const getExpertDetail = cache(async (expertId: string) => {
  if (!isId(expertId)) return null;
  const now = new Date();
  // Public expert detail page — explicit allowlist `select` instead of bare
  // `include` so we never leak India statutory PII (udyamNumber, MSME status,
  // etc.) onto a public route. Add new fields here only if the public profile
  // actually renders them.
  const expert = await prisma.expertProfile.findUnique({
    relationLoadStrategy: "join",
    where: {
      id: expertId,
      verificationStatus: "VERIFIED",
      // #781 §B — soft-deleted profiles leave public surfaces (treated as not-found)
      deletedAt: null,
    },
    select: {
      id: true,
      description: true,
      experience: true,
      // #1554 — the visible review count, live rows only; the blended
      // `reviewCount` column is gone with the reset.
      // "Reviews (N)" counts what the public list shows.
      _count: {
        select: {
          reviews: { where: { deletedAt: null, AND: [PUBLIC_REVIEW_WHERE] } },
        },
      },
      // The published score (NULL below the reviewer gate) and its distinct reviewers.
      publishedRating: true,
      ratedReviewerCount: true,
      headline: true,
      websiteUrl: true,
      twitterUrl: true,
      githubUrl: true,
      videoIntroUrl: true,
      // Public URLs in the public `profile-media` bucket.
      coverImagePath: true,
      videoIntroPath: true,
      videoIntroDurationSeconds: true,
      languages: true,
      toolsAndTechnologies: true,
      mentoringStyle: true,
      offeringFormats: true,
      profileCompletionPercentage: true,
      isVerified: true,
      verificationStatus: true,
      learnersHelpedCount: true,
      domainId: true,
      scheduleType: true,
      // #1703 D1/D4 — the CTA and the badge read these; not PII.
      bookingMode: true,
      isAcceptingRequests: true,
      userId: true,
      isIndependent: true,
      createdAt: true,
      updatedAt: true,
      user: {
        select: {
          id: true,
          name: true,
          image: true,
          profileDisplayImage: true,
          bio: true,
          city: true,
          country: true,
          linkedinUrl: true,
          timezone: true,
          workExperiences: {
            orderBy: [
              { isCurrent: "desc" as const },
              { startDate: "desc" as const },
            ],
          },
          educations: {
            orderBy: { endYear: "desc" as const },
          },
          certifications: {
            orderBy: { issueDate: "desc" as const },
            select: publicCertificationSelect,
          },
        },
      },
      achievements: {
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          id: true,
          title: true,
          description: true,
          url: true,
          achievementType: true,
        },
      },
      domain: true,
      subDomains: true,
      tags: true,
      availabilityWindowsWeekly: true,
      availabilityWindowsCustom: { where: liveCustomWindowWhere(now) },
      // #1527 Q4 — this feeds ExpertPricing, the main buy surface: only plans
      // a buyer can purchase (not DRAFT, archived or ORG_ONLY). The page has
      // no owner preview; authors see drafts in their planner.
      // The pricing toggle opens on the first option, so both lists are ordered
      // by the length it sorts on, with the id as the tie-break.
      consultationPlans: {
        where: oneOnOnePlanDiscoverableWhere(),
        orderBy: [{ durationInHours: "asc" }, { id: "asc" }],
      },
      mentorshipPlans: {
        where: oneOnOnePlanDiscoverableWhere(),
        orderBy: [{ durationInMonths: "asc" }, { id: "asc" }],
        include: {
          mentorshipContents: {
            orderBy: { order: "asc" as const },
          },
        },
      },
      webinarPlans: { where: eventPlanDiscoverableWhere() },
      classPlans: {
        where: eventPlanDiscoverableWhere(),
        include: {
          // The next scheduled batch only, so the card can say when it starts.
          classes: {
            where: {
              status: "SCHEDULED",
              deletedAt: null,
              schedulingPeriodStartsAt: { gt: now },
            },
            orderBy: { schedulingPeriodStartsAt: "asc" },
            take: 1,
            select: { id: true, schedulingPeriodStartsAt: true },
          },
        },
      },
    },
  });
  if (!expert) return null;
  const [fullyBooked, filed] = await Promise.all([
    planClientsFull(prisma, expert.id),
    // Which certifications have a file: ids only, the private path is never read.
    prisma.certification.findMany({
      where: { userId: expert.userId, fileStoragePath: { not: null } },
      select: { id: true },
    }),
  ]);
  const filedIds = new Set(filed.map((row) => row.id));
  const user = {
    ...expert.user,
    certifications: expert.user.certifications.map((certification) => ({
      ...certification,
      documentOnFile: filedIds.has(certification.id),
    })),
  };

  // The Prisma client extension at lib/prisma.ts:121-124 converts BigInt
  // `pricePaise` → Number for all four plan models. But the rows returned by
  // the extended client are Proxy-wrapped; Next.js's RSC serializer
  // flags them as "objects with symbol properties (nodejs.util.inspect.custom)".
  // JSON round-trip strips every non-serializable artifact (Proxies,
  // symbols, methods) and yields true plain objects. Dates become ISO
  // strings — downstream client components already format them via
  // formatInTimeZone / date-fns, so this is safe here.
  try {
    return JSON.parse(
      JSON.stringify({ ...expert, user, planClientsFull: fullyBooked }),
    ) as Omit<typeof expert, "user"> & {
      user: typeof user;
      planClientsFull: boolean;
    };
  } catch (error) {
    // A throw here means the row picked up something non-JSON-safe (a
    // serialization regression, not a missing/empty result) — the public
    // detail page would otherwise 500 with no trace of why.
    reportSentryError(error, { subsystem: "expert" });
    throw error;
  }
});

/** The profile's first page of reviews, newest first; later pages come from `GET /api/user/reviews`. */
export const getExpertReviews = cache((expertProfileId: string) =>
  readPublicReviewsPage(prisma, publicExpertReviewsWhere({ expertProfileId })),
);

/** The star breakdown, from one grouped read over every review the public list may show. */
export const getExpertReviewSummary = cache(
  (expertProfileId: string): Promise<PublicReviewSummary> =>
    readPublicReviewSummary(
      prisma,
      publicExpertReviewsWhere({ expertProfileId }),
    ),
);
