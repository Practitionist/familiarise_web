import { Suspense } from "react";

import { ClosingBand } from "@/components/explore/details/ClosingBand";
import { getPlanReviews } from "@/lib/data/plan-reviews";
import { reportSentryError } from "@/lib/observability/report";
import type { ReviewPlan } from "@/lib/reviews-plan";
import type { PublicReviewsSource } from "@/schemas/public-reviews";
import { ReviewsSection } from "@/app/explore/experts/[expertId]/components/ReviewsSection";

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

const HEADING_ID = "plan-reviews-pending";

/** The reviews band while it has no list to show. */
function PendingReviews({ note }: Readonly<{ note?: string }>) {
  return (
    <ClosingBand id="reviews" labelledBy={HEADING_ID}>
      <h2
        id={HEADING_ID}
        className="mb-6 font-headline text-[clamp(2rem,3vw,4rem)] font-extrabold leading-none tracking-[-0.045em]"
      >
        Reviews
      </h2>
      {note ? (
        <p className="text-zinc-300">{note}</p>
      ) : (
        <div
          aria-hidden="true"
          className="h-48 animate-pulse rounded-[20px] bg-white/10 motion-reduce:animate-none"
        />
      )}
    </ClosingBand>
  );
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
      <PendingReviews note="Couldn’t load reviews. Please refresh the page." />
    );
  }
  const { breakdown } = reviews.summary;
  const listed = Object.values(breakdown).reduce((sum, n) => sum + n, 0);
  return (
    <ReviewsSection
      source={sourceOf(plan)}
      firstPage={reviews.firstPage}
      summary={reviews.summary}
      viewerSignedIn={viewerSignedIn}
      reviewCount={listed}
      withheld={reviews.withheld}
      publishedRating={publishedRating}
      ratedReviewerCount={ratedReviewerCount}
    />
  );
}

/** The plan's reviews, streamed after the rest of the page so they never hold its first paint. */
export function PlanReviews(props: Readonly<PlanReviewsProps>) {
  return (
    <Suspense fallback={<PendingReviews />}>
      <PlanReviewsList {...props} />
    </Suspense>
  );
}
