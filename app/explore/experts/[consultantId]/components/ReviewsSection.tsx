"use client";

import Link from "next/link";
import { CalendarCheck, Star, MessageSquare } from "lucide-react";
import type { ExpertReviewSummary } from "@/lib/data/expert-reviews";
import type { PublicReviewCard } from "@/schemas/public-reviews";
import Review from "./Review";
import { MoreReviews } from "./MoreReviews";
import { ReviewReportMenu } from "./ReviewReportMenu";
import { StarBreakdownBars } from "./StarBreakdownBars";
import { PROFILE_SECTION_SCROLL_MARGIN } from "./ProfileAnchorTabs";

interface ReviewsSectionProps {
  consultantId: string;
  /** The first page, newest first; "Show more" reads the pages after it. */
  firstPage: { reviews: PublicReviewCard[]; nextCursor: string | null };
  /** Read over every live review, never derived from the page: which tracks
   *  hold one, and how many hold each star rating. */
  summary: ExpertReviewSummary;
  /** Signed-in viewers may report a review; others are asked to sign in. */
  viewerSignedIn: boolean;
  /**
   * #705 — the published score, or null when too few sessions have been rated
   * to publish one. Passed in rather than derived here: this list is a `take`
   * page, so averaging it disagreed with the profile's own number for anyone
   * with more reviews than the page size, and it counted a 200-seat webinar's
   * attendees as 200 data points.
   */
  reviewCount: number;
  /**
   * #1300 (ADR 29) — the two tracks, shown side by side rather than blended.
   * NULL on either means SUPPRESSED — below its own threshold — never zero, and
   * the two thresholds are independent, so an expert can be published on one and
   * withheld on the other.
   */
  publishedRatingOneToOne: number | null;
  publishedRatingGroup: number | null;
  ratedClientsOneToOne: number;
  ratedEventsGroup: number;
  /** The per-user "may you review this expert" island. Rendered here because
   *  this is where the review lives and where you read the others. */
  composer?: React.ReactNode;
}

export function ReviewsSection({
  consultantId,
  firstPage,
  summary,
  viewerSignedIn,
  reviewCount,
  publishedRatingOneToOne,
  publishedRatingGroup,
  ratedClientsOneToOne,
  ratedEventsGroup,
  composer,
}: ReviewsSectionProps) {
  const reviews = firstPage.reviews;
  const reviewTracks = summary.tracks;
  const actionsFor = (reviewId: string) => (
    <ReviewReportMenu reviewId={reviewId} signedIn={viewerSignedIn} />
  );
  // A track appears when this consultant demonstrably does that kind of work.
  //
  // The counts alone are not that test: they count QUALIFYING data points, so a
  // consultant who has run ten webinars that each drew two responses has
  // `ratedEventsGroup === 0` and would have looked like somebody who never runs
  // group sessions. `reviewTracks` is the honest signal, and it comes from the
  // data layer rather than from `reviews`, which is one page.
  //
  // Still filtered rather than always rendering both: telling a consultant who
  // has only ever done one-to-one work that they have "not enough rated group
  // sessions yet" implies they run them.
  const tracks = [
    {
      label: "one-to-one",
      score: publishedRatingOneToOne,
      count: ratedClientsOneToOne,
      unit: "clients",
      present: reviewTracks.ONE_TO_ONE,
    },
    {
      label: "group sessions",
      score: publishedRatingGroup,
      count: ratedEventsGroup,
      unit: "events",
      present: reviewTracks.GROUP,
    },
  ].filter((t) => t.score !== null || t.count > 0 || t.present);
  // `id="reviews"` so the appointment page can deep-link here: the review
  // composer used to live there, and now only a link does.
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
            {/* Two numbers, never one blend (ADR 29): each track shows its mean
                and count, or "not enough yet". */}
            <div className="mt-0.5 flex flex-wrap items-center gap-x-4 gap-y-1">
              {tracks.length > 0
                ? tracks.map((t) => (
                    <div key={t.label} className="flex items-center gap-1">
                      {t.score !== null ? (
                        <>
                          <Star className="w-4 h-4 fill-amber-400 text-amber-400" />
                          <span className="text-sm font-medium text-muted-foreground">
                            {t.score.toFixed(1)} {t.label}
                          </span>
                          <span className="text-xs text-muted-foreground/70">
                            · {t.count} {t.unit}
                          </span>
                        </>
                      ) : (
                        <span className="text-sm text-muted-foreground">
                          Not enough rated {t.label} yet
                        </span>
                      )}
                    </div>
                  ))
                : reviewCount > 0 && (
                    <span className="text-sm text-muted-foreground">
                      Not enough rated sessions yet to show an average
                    </span>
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
                consultantId={consultantId}
                firstIds={reviews.map((r) => r.id)}
                firstCursor={firstPage.nextCursor}
                actionsFor={actionsFor}
              />
            )}
          </>
        ) : (
          <div className="text-center py-10">
            <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-muted flex items-center justify-center">
              <MessageSquare className="w-8 h-8 text-muted-foreground/70" />
            </div>
            <p className="text-muted-foreground">No reviews yet</p>
            <p className="text-sm text-muted-foreground/70 mt-1">
              After a session with this expert, you can review them here.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
