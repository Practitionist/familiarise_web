import { Prisma, type PlanEmailSupport } from "@prisma/client";

/**
 * Represents an ExpertProfile with specific included relations.
 * This type uses Prisma's generated types to ensure type safety and consistency with the database schema.
 *
 * @typedef {Object} TExpertProfile
 * @property {Object} user - The user associated with this expert profile.
 * @property {Object[]} availabilityWindowWeekly - Weekly availability slots for recurring schedules.
 * @property {Object[]} availabilityWindowCustom - Custom availability slots for flexible scheduling.
 * @property {Object[]} consultationPlans - Consultation plans offered by the expert.
 * @property {Object[]} mentorshipPlans - Mentorship plans offered by the expert.
 * @property {Object[]} webinarPlans - Webinar plans offered by the expert.
 * @property {Object[]} classPlans - Class plans offered by the expert.
 * @property {Object[]} reviews - Reviews received by the expert.
 */
export type TExpertProfile = Prisma.ExpertProfileGetPayload<{
  include: {
    user: true;
    domain: true;
    subDomains: true;
    tags: true;
    availabilityWindowsWeekly: true;
    availabilityWindowsCustom: true;
    consultationPlans: true;
    mentorshipPlans: {
      include: {
        mentorshipContents: true;
      };
    };
    webinarPlans: true;
    classPlans: true;
    reviews: true;
  };
}> & {
  /** Owner reads only: names the hours shown, sent back with an hours save. */
  availabilityDigest?: string;
};

/**
 * Data shape for expert cards in public listings.
 * Used by FeaturedExperts, ExpertRow, ExpertMiniCard, ExpertCard,
 * and FeaturedExpertsSection. Works with both server (lib/data/) and
 * client (useExperts hook) data sources via structural typing.
 */
export interface IExpertCardData {
  id: string;
  /** The published score; null until MIN_DISTINCT_REVIEWERS distinct reviewers count toward it. */
  rating: number | null;
  /** The distinct reviewers the score rests on (`ratedReviewerCount`). */
  reviewCount?: number;
  headline: string | null;
  experience: number | null;
  description: string | null;
  createdAt: Date;
  isVerified?: boolean;
  user: {
    id: string;
    name: string;
    image: string | null;
    profileDisplayImage?: string | null;
    email?: string;
    workExperiences?: Array<{
      title: string;
      company: string;
      companyDomain: string | null;
      isCurrent: boolean;
    }>;
  };
  languages?: string[];
  domain: { id: string; name: string } | null;
  subDomains: { id: string; name: string }[];
  tags: { id: string; name: string }[];
  reviews?: { rating: number }[];
  organizationBadge?: {
    name: string;
    slug: string;
    logo: string | null;
    kind?: "AGENCY" | "ENTERPRISE" | "SOLO_PRACTICE" | null;
  } | null;
  /** Cached affiliation flag — true = Independent, false = Agency/Org. */
  isIndependent?: boolean;
  /** 1:1 consultation plans (per-session). Drawer headline only — cards stay subscription-led. */
  consultationPlans?: Array<{
    id: string;
    title: string;
    pricePaise: number;
    durationInHours: number;
  }>;
  mentorshipPlans?: Array<{
    id: string;
    title: string;
    pricePaise: number;
    /** Set when the plan is sold in weeks; the months then only round it. */
    durationInWeeks: number | null;
    durationInMonths: number;
    sessionsPerWeek: number | null;
    emailSupport: PlanEmailSupport | null;
    totalSessions: number | null;
    /** Whether this plan offers a trial at all. */
    trialEnabled: boolean;
    /** 0 = free intro call; >0 = paid trial. Drives the card's Trial CTA. */
    trialPricePaise: number;
  }>;
}
