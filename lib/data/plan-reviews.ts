/** A class or webinar page's reviews: the profile's list and breakdown, filtered to the plan's runs. */
import prisma, { type PrismaLike } from "@/lib/prisma";
import { renderMemo } from "@/lib/render-memo";
import {
  readPublicReviewSummary,
  readPublicReviewsPage,
  type PublicReviewSummary,
  type PublicReviewsPage,
} from "@/lib/data/expert-reviews";
import {
  planListWhere,
  planListsAnonymous,
  planReviewsWhere,
  type ReviewPlan,
} from "@/lib/reviews-plan";

export interface PlanReviews {
  firstPage: PublicReviewsPage;
  /** The plan's live listed reviews by stars: below the gate, without the withheld anonymous ones. */
  summary: PublicReviewSummary;
  /** Live anonymous reviews left out of the list and the stars below the gate; the score counts only the scored ones. */
  withheld: number;
}

/**
 * The plan's first listed page, newest first, and its star breakdown: one
 * joined read and one grouped read. `ratedReviewerCount` is the plan's stored count.
 */
export async function readPlanReviews(
  db: PrismaLike,
  plan: ReviewPlan,
  ratedReviewerCount: number,
): Promise<PlanReviews> {
  const firstPage = await readPublicReviewsPage(
    db,
    planListWhere(plan, ratedReviewerCount),
  );
  const withhold = !planListsAnonymous(ratedReviewerCount);
  // A histogram with a withheld review in it would give away its rating by subtraction.
  const summary = await readPublicReviewSummary(
    db,
    planReviewsWhere([plan]),
    withhold,
  );
  const withheld = withhold ? summary.anonymous : 0;
  return { firstPage, summary, withheld };
}

/** Per request, like the profile's reviews; later pages come from `GET /api/user/reviews`. */
export const getPlanReviews = renderMemo(
  (
    kind: ReviewPlan["kind"],
    id: string,
    ratedReviewerCount: number,
  ): Promise<PlanReviews> =>
    readPlanReviews(prisma, { kind, id }, ratedReviewerCount),
);

/** What the list route needs to gate a plan the way its page does, and to apply the anonymous rule. */
const planGateSelect = {
  visibility: true,
  organizationId: true,
  archivedAt: true,
  expertProfileId: true,
  expertProfile: { select: { verificationStatus: true, deletedAt: true } },
  ratedReviewerCount: true,
} as const;

/** The plan page's gate input for one plan, from one statement; null for an unknown id. */
export function readPlanGate(db: PrismaLike, plan: ReviewPlan) {
  // The detail readers' own owner filter: a soft-deleted owner's plan is not found.
  const where = {
    id: plan.id,
    OR: [{ expertProfile: null }, { expertProfile: { deletedAt: null } }],
  };
  return plan.kind === "webinar"
    ? db.webinarPlan.findFirst({ where, select: planGateSelect })
    : db.classPlan.findFirst({ where, select: planGateSelect });
}
