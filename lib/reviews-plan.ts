/**
 * The webinar or class plan a review belongs to and the filter for a plan's
 * reviews. Imports no database client, so a public page's reader can use it
 * without loading the scoring module.
 */
import type { Prisma } from "@prisma/client";
import { MIN_DISTINCT_REVIEWERS } from "@/lib/reviews-display";

/** A webinar plan or a class plan, the two kinds of plan that carry their own score. */
export type ReviewPlan = { kind: "webinar" | "class"; id: string };

/** The reviews of these plans, across every run of each. */
export function planReviewsWhere(
  plans: ReviewPlan[],
): Prisma.ExpertReviewWhereInput {
  const ids = (kind: ReviewPlan["kind"]) =>
    plans.filter((p) => p.kind === kind).map((p) => p.id);
  const webinarPlanIds = ids("webinar");
  const classPlanIds = ids("class");
  return {
    appointment: {
      OR: [
        ...(webinarPlanIds.length
          ? [{ webinar: { webinarPlanId: { in: webinarPlanIds } } }]
          : []),
        ...(classPlanIds.length
          ? [{ class: { classPlanId: { in: classPlanIds } } }]
          : []),
      ],
    },
  };
}

/** A plan lists its anonymous reviews once as many counted reviewers as publish its score have rated it. */
export function planListsAnonymous(ratedReviewerCount: number): boolean {
  return ratedReviewerCount >= MIN_DISTINCT_REVIEWERS;
}

/** The plan's listed reviews: below the gate an anonymous review counts but is not listed. */
export function planListWhere(
  plan: ReviewPlan,
  ratedReviewerCount: number,
): Prisma.ExpertReviewWhereInput {
  const where = planReviewsWhere([plan]);
  return planListsAnonymous(ratedReviewerCount)
    ? where
    : { ...where, isAnonymous: false };
}

const NOT_ORG_ONLY = { visibility: { not: "ORG_ONLY" as const } };

/**
 * What an expert-level public reader may show: never a review whose booking's
 * plan, of any type, is organisation-only (its members see it on the plan's
 * page; the expert's score still counts it). Archived plans' reviews stay: they
 * are the expert's reputation, and archiving must not bury a bad review.
 */
export const PUBLIC_REVIEW_WHERE: Prisma.ExpertReviewWhereInput = {
  OR: [
    { appointmentId: null },
    // A booking with no plan behind it.
    {
      appointment: {
        consultationId: null,
        mentorshipId: null,
        webinarId: null,
        classId: null,
        trial: { is: null },
      },
    },
    { appointment: { consultation: { consultationPlan: NOT_ORG_ONLY } } },
    { appointment: { mentorship: { mentorshipPlan: NOT_ORG_ONLY } } },
    { appointment: { trial: { mentorshipPlan: NOT_ORG_ONLY } } },
    { appointment: { webinar: { webinarPlan: NOT_ORG_ONLY } } },
    { appointment: { class: { classPlan: NOT_ORG_ONLY } } },
  ],
};

/** `where` narrowed to what an expert-level public reader may show. */
export function publicExpertReviewsWhere(
  where: Prisma.ExpertReviewWhereInput,
): Prisma.ExpertReviewWhereInput {
  return { AND: [where, PUBLIC_REVIEW_WHERE] };
}
