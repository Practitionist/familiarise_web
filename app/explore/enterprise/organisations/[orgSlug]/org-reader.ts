import { cache } from "react";
import prisma from "@/lib/prisma";
import { webHref } from "@/schemas/url";
import {
  eventPlanDiscoverableWhere,
  oneOnOnePlanDiscoverableWhere,
} from "@/lib/api/plans/visibility";
import {
  bookableCallsQuery,
  LISTED_EXPERT_MEMBERSHIP_WHERE,
  LISTED_ORGANISATION_WHERE,
  MEMBERSHIP_ORDER,
  orgEventPlanWhere,
  orgOneOnOnePlanWhere,
  orgProductWhere,
} from "@/lib/data/organisation-public-query";
import { toOrgPage } from "@/lib/explore/organisation-page";

/** Bounds far above any real organisation, so the page shows everyone and everything. */
const PEOPLE_READ = 500;
const PLANS_READ = 100;
const RUNS_READ = 20;

const PLAN_CARD_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  description: true,
  pricePaise: true,
  expertProfile: { select: { user: { select: { name: true } } } },
} as const;

const PLAN_ORDER: { createdAt?: "asc"; id?: "asc" }[] = [
  { createdAt: "asc" },
  { id: "asc" },
];

// React.cache so the layout, generateMetadata() and the page share one read per request.
export const fetchOrgBySlug = cache(async (slug: string) => {
  const now = new Date();
  const one = { select: { id: true }, take: 1 } as const;
  const row = await prisma.organization.findFirst({
    relationLoadStrategy: "join",
    where: { slug, ...LISTED_ORGANISATION_WHERE },
    select: {
      id: true,
      name: true,
      canSponsor: true,
      brandingProfile: {
        select: {
          logo: true,
          bannerImage: true,
          description: true,
          website: true,
          directoryType: true,
        },
      },
      orgMemberships: {
        where: LISTED_EXPERT_MEMBERSHIP_WHERE,
        orderBy: MEMBERSHIP_ORDER,
        take: PEOPLE_READ,
        select: {
          expertProfile: {
            select: {
              id: true,
              headline: true,
              experience: true,
              // The published score only; NULL below the gate renders nothing.
              publishedRating: true,
              ratedReviewerCount: true,
              domain: { select: { name: true } },
              user: {
                select: {
                  name: true,
                  image: true,
                  profileDisplayImage: true,
                  workExperiences: {
                    select: { title: true, company: true, isCurrent: true },
                    orderBy: [{ isCurrent: "desc" }, { startDate: "desc" }],
                    take: 1,
                  },
                },
              },
              consultationPlans: {
                ...bookableCallsQuery(),
                take: 1,
                select: { pricePaise: true, durationInHours: true },
              },
              mentorshipPlans: {
                where: oneOnOnePlanDiscoverableWhere(),
                ...one,
              },
              classPlans: { where: eventPlanDiscoverableWhere(), ...one },
              webinarPlans: { where: eventPlanDiscoverableWhere(), ...one },
            },
          },
        },
      },
      consultationPlans: {
        where: orgOneOnOnePlanWhere(),
        orderBy: PLAN_ORDER,
        take: PLANS_READ,
        select: { ...PLAN_CARD_SELECT, durationInHours: true },
      },
      mentorshipPlans: {
        where: orgOneOnOnePlanWhere(),
        orderBy: PLAN_ORDER,
        take: PLANS_READ,
        select: {
          ...PLAN_CARD_SELECT,
          totalSessions: true,
          durationInWeeks: true,
          durationInMonths: true,
        },
      },
      classPlans: {
        where: orgEventPlanWhere(),
        orderBy: PLAN_ORDER,
        take: PLANS_READ,
        select: {
          ...PLAN_CARD_SELECT,
          level: true,
          language: true,
          totalSessions: true,
          durationInMonths: true,
          classes: {
            where: {
              status: "SCHEDULED",
              deletedAt: null,
              schedulingPeriodStartsAt: { gt: now },
            },
            orderBy: { schedulingPeriodStartsAt: "asc" },
            take: 1,
            select: { schedulingPeriodStartsAt: true },
          },
        },
      },
      webinarPlans: {
        where: orgEventPlanWhere(),
        orderBy: PLAN_ORDER,
        take: PLANS_READ,
        select: {
          ...PLAN_CARD_SELECT,
          level: true,
          language: true,
          durationInHours: true,
          webinars: {
            where: { status: "SCHEDULED", deletedAt: null },
            orderBy: { createdAt: "desc" },
            take: RUNS_READ,
            select: {
              appointment: {
                select: {
                  occurrences: {
                    where: {
                      deletedAt: null,
                      isTentative: false,
                      completionStatus: {
                        notIn: ["CANCELLED", "RESCHEDULED"],
                      },
                      startsAt: { gt: now },
                    },
                    orderBy: { startsAt: "asc" },
                    take: 1,
                    select: { startsAt: true },
                  },
                },
              },
            },
          },
        },
      },
      _count: {
        select: { digitalProducts: { where: orgProductWhere() } },
      },
    },
  });
  if (!row) return null;
  const page = toOrgPage(row);
  // Rendered as a public href, so anything but http(s) is dropped.
  return { ...page, website: webHref(page.website) };
});
