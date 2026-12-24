"use client";

import Link from "next/link";
import type { PublicReviewSummary } from "@/lib/data/expert-reviews";
import {
  NOT_ENOUGH_RATINGS,
  scoreCountsLabel,
  withheldAnonymousLabel,
} from "@/lib/reviews-display";
import type {
  PublicReviewCard,
  PublicReviewsSource,
} from "@/schemas/public-reviews";
import Review from "./Review";
import { MoreReviews } from "./MoreReviews";
import { ReviewReportMenu } from "./ReviewReportMenu";
import { StarBreakdownBars } from "./StarBreakdownBars";
import { ClosingBand } from "@/components/explore/details/ClosingBand";
import {
  DISPLAY,
  FOCUS_LIGHT,
  SILVER,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import { HEADING } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

interface ReviewsSectionProps {
  /** An expert's reviews on their profile, or a class or webinar plan's on its page. */
  source: PublicReviewsSource;
  /** The first page, newest first; "Show more" reads the pages after it. */
  firstPage: { reviews: PublicReviewCard[]; nextCursor: string | null };
  /** Read over every listed review, never derived from the page: how many hold each star rating. */
  summary: Pick<PublicReviewSummary, "breakdown">;
  /** Signed-in viewers may report a review; others are asked to sign in. */
  viewerSignedIn: boolean;
  /** Live reviews, the number the list holds; the score counts reviewers, not reviews. */
  reviewCount: number;
  /** A plan's anonymous reviews below the gate: not in the list, its count or the breakdown. */
  withheld?: number;
  /** The published score, NULL below the reviewer gate, never zero. */
  publishedRating: number | null;
  ratedReviewerCount: number;
  /** The per-user "may you review this expert" island. Rendered here because
   *  this is where the review lives and where you read the others. */
  composer?: React.ReactNode;
}

/** Where a list with no review yet says a review comes from. */
function emptyHint(source: PublicReviewsSource): string {
  return "expertId" in source
    ? "After a session with this expert, you can review them here."
    : "Attendees can review it from their booking.";
}

export function ReviewsSection({
  source,
  firstPage,
  summary,
  viewerSignedIn,
  reviewCount,
  withheld = 0,
  publishedRating,
  ratedReviewerCount,
  composer,
}: ReviewsSectionProps) {
  const reviews = firstPage.reviews;
  const rated = reviewCount + withheld;
  const actionsFor = (reviewId: string) => (
    <ReviewReportMenu reviewId={reviewId} signedIn={viewerSignedIn} />
  );
  // `id="reviews"` so a booking page, a plan page's score line and the expert's dashboard can deep-link here.
  return (
    <ClosingBand id="reviews" labelledBy="reviews-heading">
      <h2 id="reviews-heading" className={HEADING}>
        Reviews
        {reviewCount > 0 && (
          <span className={SILVER}>{` (${reviewCount})`}</span>
        )}
      </h2>
      {/* One line for the list, worded to the review rule: only people who
          booked and attended a session can post one. */}
      {reviews.length > 0 && (
        <Link
          href="/reviews-policy"
          className={cn(TEXT_LINK, FOCUS_LIGHT, "mt-1 text-zinc-400")}
        >
          Reviews from booked sessions
        </Link>
      )}

      {/* With nothing rated there is no summary, so the text takes the whole width. */}
      <div
        className={cn(
          "mt-8 grid items-start gap-x-14 gap-y-8",
          rated > 0 && "lg:grid-cols-[minmax(20rem,1fr)_minmax(0,3fr)]",
        )}
      >
        <div className="min-w-0">
          {/* The score counts reviewers and the list counts reviews, so both are labelled. */}
          {publishedRating !== null ? (
            <div className="mb-6">
              <p
                className={cn(
                  DISPLAY,
                  SILVER,
                  "pb-2 text-[clamp(6.875rem,12vw,12.5rem)] leading-none",
                )}
              >
                {publishedRating.toFixed(1)}
              </p>
              <p>{scoreCountsLabel(ratedReviewerCount, reviewCount)}</p>
            </div>
          ) : (
            rated > 0 && (
              <p className="mb-6 text-xl font-bold">{NOT_ENOUGH_RATINGS}</p>
            )
          )}
          {reviewCount > 0 && (
            <StarBreakdownBars breakdown={summary.breakdown} />
          )}
          {rated > 0 && (
            <details className="group/rating mb-4 border-y border-zinc-800">
              <summary
                className={cn(
                  "flex min-h-[3.75rem] cursor-pointer list-none items-center justify-between gap-5 font-bold [&::-webkit-details-marker]:hidden",
                  FOCUS_LIGHT,
                )}
              >
                <span>How ratings work</span>
                <span aria-hidden="true" className="text-2xl">
                  <span className="group-open/rating:hidden">+</span>
                  <span className="hidden group-open/rating:inline">−</span>
                </span>
              </summary>
              <p className="pb-4 text-zinc-300">
                Reviews come only from people who booked and attended. The score
                counts reviewers, not reviews, so one person with three sessions
                is counted once.
              </p>
            </details>
          )}
          {composer}
        </div>

        <div className="min-w-0">
          {reviews.length > 0 ? (
            <div className="grid items-start gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr))]">
              {reviews.map((review) => (
                <Review
                  key={review.id}
                  {...review}
                  actions={actionsFor(review.id)}
                />
              ))}
              {firstPage.nextCursor && (
                <MoreReviews
                  source={source}
                  firstIds={reviews.map((r) => r.id)}
                  firstCursor={firstPage.nextCursor}
                  actionsFor={actionsFor}
                />
              )}
            </div>
          ) : (
            withheld === 0 && (
              <div>
                <p className="font-headline text-3xl font-extrabold">
                  Been to a session? Say how it went.
                </p>
                <p className="mt-2.5 max-w-[34em] text-fluid-lg text-zinc-300">
                  {emptyHint(source)}
                </p>
                <p className="mt-2 text-sm text-zinc-400">
                  Reviews come from people who booked and attended.
                </p>
              </div>
            )
          )}
          {withheld > 0 && (
            <p className="mt-4 text-sm text-zinc-400">
              {withheldAnonymousLabel(withheld)}
            </p>
          )}
        </div>
      </div>
    </ClosingBand>
  );
}
