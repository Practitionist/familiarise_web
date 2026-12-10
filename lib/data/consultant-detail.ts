import { cache } from "react";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import {
  eventPlanDiscoverableWhere,
  oneOnOnePlanDiscoverableWhere,
} from "@/lib/api/plans/visibility";
import { planClientsFull } from "@/lib/booking/plan-demand";
import type { TReviewTrackPresence } from "@/types/review";
import {
  publicReviewSelect,
  sanitisePublicReviews,
} from "@/lib/data/review-public";
import { publicCertificationSelect } from "@/lib/data/consultant-public";
import { isId } from "@/schemas/common/id";

/**
 * Server-side data access for the expert detail page.
 * Uses the public access pattern (verified only, public user fields).
 */

export const getConsultantDetail = cache(async (consultantId: string) => {
  if (!isId(consultantId)) return null;
  // Public expert detail page — explicit allowlist `select` instead of bare
  // `include` so we (a) never leak India statutory PII (residencyStatus,
  // udyamNumber, MSME status, etc.) onto a public route, and
  // (b) avoid the "Decimal cannot be passed to Client Components" runtime
  // error from `tdsRate: Decimal?` (added by the enterprise compliance
  // scaffolds). Add new fields here only if the public profile actually
  // renders them. Surfaced during May 2026 enterprise readiness audit.
  const consultant = await prisma.expertProfile.findUnique({
    relationLoadStrategy: "join",
    where: {
      id: consultantId,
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
      _count: { select: { reviews: { where: { deletedAt: null } } } },
      // #1300 (ADR 29) — the two tracks the profile shows side by side. A
      // twelve-session 1:1 engagement and a 200-seat webinar are different
      // products, and one blended number tells a buyer of either one nothing.
      // NULL on either means SUPPRESSED, never zero.
      publishedRatingOneToOne: true,
      publishedRatingGroup: true,
      ratedClientsOneToOne: true,
      ratedEventsGroup: true,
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
      totalMenteesHelped: true,
      domainId: true,
      scheduleType: true,
      // #1703 D1/D4 — the CTA and the badge read these; not PII.
      bookingMode: true,
      acceptingRequests: true,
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
          education: {
            orderBy: { endYear: "desc" as const },
          },
          certifications: {
            orderBy: { issueDate: "desc" as const },
            select: publicCertificationSelect,
          },
        },
      },
      domain: true,
      subDomains: true,
      tags: true,
      availabilityWindowsWeekly: true,
      availabilityWindowsCustom: true,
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
              schedulingPeriodStartsAt: { gt: new Date() },
            },
            orderBy: { schedulingPeriodStartsAt: "asc" },
            take: 1,
            select: { id: true, schedulingPeriodStartsAt: true },
          },
        },
      },
    },
  });
  if (!consultant) return null;
  const [fullyBooked, filed] = await Promise.all([
    planClientsFull(prisma, consultant.id),
    // Which certifications have a file: ids only, the private path is never read.
    prisma.certification.findMany({
      where: { userId: consultant.userId, fileStoragePath: { not: null } },
      select: { id: true },
    }),
  ]);
  const filedIds = new Set(filed.map((row) => row.id));
  const user = {
    ...consultant.user,
    certifications: consultant.user.certifications.map((certification) => ({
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
      JSON.stringify({ ...consultant, user, planClientsFull: fullyBooked }),
    ) as Omit<typeof consultant, "user"> & {
      user: typeof user;
      planClientsFull: boolean;
    };
  } catch (error) {
    // A throw here means the row picked up something non-JSON-safe (a
    // serialization regression, not a missing/empty result) — the public
    // detail page would otherwise 500 with no trace of why.
    reportSentryError(error, { subsystem: "consultant" });
    throw error;
  }
});

export const getConsultantReviews = cache(
  async (consultantProfileId: string) => {
    const reviews = await prisma.expertReview.findMany({
      relationLoadStrategy: "join",
      // #693 — moderation-removed reviews stay hidden from the public page
      where: { expertProfileId: consultantProfileId, deletedAt: null },
      take: 20,
      // #1300 — the ALLOWLIST, not a bare `include`. `sanitisePublicReviews` only
      // strips the anonymous reviewer and a removed reply; swapping the sanitiser
      // while leaving the projection wide still shipped `removedBy`,
      // `revisionNo`, `ratedOccurrenceAt` and the reviewer's whole LearnerProfile
      // row into this page's client props.
      select: publicReviewSelect,
      // Ties on rating fall back to newest first, so the 20 shown do not depend on the plan.
      orderBy: [{ rating: "desc" }, { createdAt: "desc" }],
    });
    // The reviewer chose to be unnamed; that has to hold in the payload.
    return sanitisePublicReviews(reviews);
  },
);

/**
 * Which tracks this consultant has any live review in. Its own query rather
 * than a scan of `getConsultantReviews`, which is a 20-row page ordered by
 * rating: a GROUP review past that page, on an event still below
 * MIN_GROUP_RESPONSES_PER_EVENT, would otherwise hide the group track entirely
 * instead of rendering it as "not enough rated group sessions yet".
 */
export const getConsultantReviewTracks = cache(
  async (consultantProfileId: string): Promise<TReviewTrackPresence> => {
    const rows = await prisma.expertReview.groupBy({
      by: ["track"],
      where: {
        expertProfileId: consultantProfileId,
        deletedAt: null,
      },
    });
    const present = new Set(rows.map((r) => r.track));
    return {
      ONE_TO_ONE: present.has("ONE_TO_ONE"),
      GROUP: present.has("GROUP"),
    };
  },
);
