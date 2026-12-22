"use client";

import Link from "next/link";
import { CalendarCheck, Star, MessageSquare } from "lucide-react";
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
import { PROFILE_SECTION_SCROLL_MARGIN } from "./ProfileAnchorTabs";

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
  return "consultantId" in source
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
    <div
      id="reviews"
      className={`${PROFILE_SECTION_SCROLL_MARGIN} bg-card rounded-2xl border border-border p-6 md:p-8`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-muted flex items-center justify-center">
            <MessageSquare className="w-5 h-5 text-muted-foreground" />
          </div>
          <div>
            <h3 className="text-lg font-semibold text-foreground">
              Reviews ({reviewCount})
            </h3>
            {/* The score counts reviewers and the list counts reviews, so both are labelled. */}
            <div className="mt-0.5 flex flex-wrap items-center gap-1">
              {publishedRating !== null ? (
                <>
                  <Star className="w-4 h-4 fill-amber-400 text-amber-400" />
                  <span className="text-sm font-medium text-muted-foreground">
                    {publishedRating.toFixed(1)}
                  </span>
                  <span className="text-xs text-muted-foreground/70">
                    {scoreCountsLabel(ratedReviewerCount, reviewCount)}
                  </span>
                </>
              ) : (
                rated > 0 && (
                  <span className="text-sm text-muted-foreground">
                    {NOT_ENOUGH_RATINGS}
                  </span>
                )
              )}
            </div>
          </div>
        </div>
        {/* One badge for the list, worded to the review rule: only people who
            booked and attended a session with this expert can post one. */}
        {reviews.length > 0 && (
          <Link
            href="/reviews-policy"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-muted/50 px-3 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <CalendarCheck aria-hidden="true" className="h-3.5 w-3.5" />
            Reviews from booked sessions
          </Link>
        )}
      </div>

      {reviewCount > 0 && <StarBreakdownBars breakdown={summary.breakdown} />}

      {/* Header, the viewer's own form, the list: three flat siblings sharing
          one left edge. The island draws its own heading and the rule below it,
          because only it knows whether it rendered anything at all. */}
      {composer}

      <div className="space-y-3">
        {reviews.length > 0 ? (
          <>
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
          </>
        ) : (
          withheld === 0 && (
            <div className="text-center py-10">
              <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-muted flex items-center justify-center">
                <MessageSquare className="w-8 h-8 text-muted-foreground/70" />
              </div>
              <p className="text-muted-foreground">No reviews yet</p>
              <p className="text-sm text-muted-foreground/70 mt-1">
                {emptyHint(source)}
              </p>
            </div>
          )
        )}
        {withheld > 0 && (
          <p className="text-sm text-muted-foreground">
            {withheldAnonymousLabel(withheld)}
          </p>
        )}
      </div>
    </div>
  );
}
