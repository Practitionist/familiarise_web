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

/**
 * What an expert-level public reader may show: never a review of an
 * organisation-only plan, which only its members see on the plan's page; the
 * expert's score still counts it. An archived plan's reviews stay: they are the
 * expert's reputation, and archiving must not bury a bad review.
 */
export const PUBLIC_REVIEW_WHERE: Prisma.ExpertReviewWhereInput = {
  OR: [
    { appointmentId: null },
    { appointment: { webinarId: null, classId: null } },
    {
      appointment: {
        webinar: { webinarPlan: { visibility: { not: "ORG_ONLY" } } },
      },
    },
    {
      appointment: {
        class: { classPlan: { visibility: { not: "ORG_ONLY" } } },
      },
    },
  ],
};

/** `where` narrowed to what an expert-level public reader may show. */
export function publicExpertReviewsWhere(
  where: Prisma.ExpertReviewWhereInput,
): Prisma.ExpertReviewWhereInput {
  return { AND: [where, PUBLIC_REVIEW_WHERE] };
}
