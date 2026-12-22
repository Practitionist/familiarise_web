import { Star } from "lucide-react";

import { NOT_ENOUGH_RATINGS, reviewerCountLabel } from "@/lib/reviews-display";

/**
 * A class or webinar page's own score in its hero, linking to its reviews: the
 * plan's published score and reviewers, or "Not enough ratings yet", never the host's.
 */
export function PlanScoreLine({
  publishedRating,
  ratedReviewerCount,
}: Readonly<{ publishedRating: number | null; ratedReviewerCount: number }>) {
  return (
    <a
      href="#reviews"
      className="inline-flex items-center gap-1.5 text-sm text-white/80 hover:text-white"
    >
      {publishedRating === null ? (
        NOT_ENOUGH_RATINGS
      ) : (
        <>
          <Star
            aria-hidden="true"
            className="h-4 w-4 fill-amber-400 text-amber-400"
          />
          <span>{`${publishedRating.toFixed(1)} (${reviewerCountLabel(ratedReviewerCount)})`}</span>
        </>
      )}
    </a>
  );
}
