/** A class or webinar page's reviews: the profile's list and breakdown, filtered to the plan's runs. */
import prisma, { type PrismaLike } from "@/lib/prisma";
import { renderMemo } from "@/lib/render-memo";
import {
  readPublicReviewSummary,
  readPublicReviewsPage,
  type PublicReviewSummary,
  type PublicReviewsPage,
} from "@/lib/data/expert-reviews";
import { planReviewsWhere, type ReviewPlan } from "@/lib/reviews-plan";

export interface PlanReviews {
  firstPage: PublicReviewsPage;
  summary: PublicReviewSummary;
}

/** The plan's first page, newest first, and its star breakdown: one joined read and one grouped read. */
export async function readPlanReviews(
  db: PrismaLike,
  plan: ReviewPlan,
): Promise<PlanReviews> {
  const where = planReviewsWhere([plan]);
  const firstPage = await readPublicReviewsPage(db, where);
  const summary = await readPublicReviewSummary(db, where);
  return { firstPage, summary };
}

/** Per request, like the profile's reviews; later pages come from `GET /api/user/reviews`. */
export const getPlanReviews = renderMemo(
  (kind: ReviewPlan["kind"], id: string): Promise<PlanReviews> =>
    readPlanReviews(prisma, { kind, id }),
);
