import { FOCUS_LIGHT, TEXT_LINK } from "@/components/explore/details/styles";
import { NOT_ENOUGH_RATINGS, reviewerCountLabel } from "@/lib/reviews-display";

/**
 * A class or webinar page's own score in its hero, linking to its reviews: the
 * plan's published score and reviewers, or "Not enough ratings yet", never the host's.
 */
export function PlanScoreLine({
  publishedRating,
  ratedReviewerCount,
  large = false,
}: Readonly<{
  publishedRating: number | null;
  ratedReviewerCount: number;
  /** The hero's figure, with its reviewers underneath. */
  large?: boolean;
}>) {
  const link = `${TEXT_LINK} ${FOCUS_LIGHT}`;
  if (publishedRating === null) {
    return (
      <a href="#reviews" className={link}>
        {NOT_ENOUGH_RATINGS}
      </a>
    );
  }
  const score = publishedRating.toFixed(1);
  const reviewers = reviewerCountLabel(ratedReviewerCount);
  if (large) {
    return (
      <>
        <b className="block whitespace-nowrap font-headline text-[clamp(2.25rem,3.3vw,5.25rem)] font-extrabold leading-tight tracking-[-0.04em] text-page-soft">
          {score}
        </b>
        <a href="#reviews" className={link}>
          {reviewers}
        </a>
      </>
    );
  }
  return (
    <a href="#reviews" className={link}>
      <span aria-hidden="true">★</span>
      <span>{`${score} (${reviewers})`}</span>
    </a>
  );
}
