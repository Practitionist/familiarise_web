import { Suspense } from "react";

import { Skeleton } from "@/components/ui/skeleton";
import { getPlanReviews } from "@/lib/data/plan-reviews";
import { reportSentryError } from "@/lib/observability/report";
import type { ReviewPlan } from "@/lib/reviews-plan";
import type { PublicReviewsSource } from "@/schemas/public-reviews";
import { ReviewsSection } from "@/app/explore/experts/[consultantId]/components/ReviewsSection";

interface PlanReviewsProps {
  plan: ReviewPlan;
  /** The plan's own score, NULL below the reviewer gate. */
  publishedRating: number | null;
  ratedReviewerCount: number;
  viewerSignedIn: boolean;
}

function sourceOf(plan: ReviewPlan): PublicReviewsSource {
  return plan.kind === "webinar"
    ? { webinarPlanId: plan.id }
    : { classPlanId: plan.id };
}

async function PlanReviewsList({
  plan,
  publishedRating,
  ratedReviewerCount,
  viewerSignedIn,
}: Readonly<PlanReviewsProps>) {
  const reviews = await getPlanReviews(
    plan.kind,
    plan.id,
    ratedReviewerCount,
  ).catch((error) => {
    reportSentryError(error, { subsystem: "reviews" });
    return null;
  });
  if (!reviews) {
    return (
      <p className="text-sm text-muted-foreground">
        Couldn&apos;t load reviews. Please refresh the page.
      </p>
    );
  }
  const { breakdown } = reviews.summary;
  const rated = Object.values(breakdown).reduce((sum, n) => sum + n, 0);
  return (
    <ReviewsSection
      source={sourceOf(plan)}
      firstPage={reviews.firstPage}
      summary={reviews.summary}
      viewerSignedIn={viewerSignedIn}
      reviewCount={rated - reviews.withheld}
      withheld={reviews.withheld}
      publishedRating={publishedRating}
      ratedReviewerCount={ratedReviewerCount}
    />
  );
}

/** The plan's reviews, streamed after the rest of the page so they never hold its first paint. */
export function PlanReviews(props: Readonly<PlanReviewsProps>) {
  return (
    <Suspense fallback={<Skeleton className="h-48 w-full rounded-2xl" />}>
      <PlanReviewsList {...props} />
    </Suspense>
  );
}
