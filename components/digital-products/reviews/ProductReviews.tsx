import type { ReactNode } from "react";

import { SILVER, SUBTITLE } from "@/components/explore/details/styles";
import type { ProductReviewsView } from "@/lib/data/digital-product-reviews";
import {
  REVIEWS_SOURCE_TEXT,
  ratingSummaryText,
} from "@/lib/digital-products/review-display";
import { cn } from "@/utils/tailwind";
import { StarRating } from "./StarRating";
import { REVIEW_GRID, ReviewItem } from "./ReviewItem";
import { MoreProductReviews } from "./MoreProductReviews";

/**
 * The product page's reviews for every viewer, on its black closing band; the
 * product's manager also gets reply and report. `children` sits under the score.
 */
export function ProductReviews({
  productId,
  view,
  sellerName,
  managesProduct,
  children,
}: Readonly<{
  productId: string;
  view: ProductReviewsView;
  sellerName: string;
  managesProduct: boolean;
  children?: ReactNode;
}>) {
  return (
    // `dark` gives the shared buttons and fields their colours for black.
    <div className="dark">
      <h2
        id="product-reviews"
        className={cn(
          SILVER,
          "mb-6 font-headline text-[clamp(2rem,3vw,3.5rem)] font-extrabold leading-none tracking-[-0.04em]",
        )}
      >
        Reviews{view.reviewCount > 0 && ` (${view.reviewCount})`}
      </h2>
      <div className="grid items-start gap-x-14 gap-y-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
        <div className="min-w-0 space-y-4">
          {view.rating ? (
            <div>
              <p className="font-headline text-[clamp(5.5rem,11vw,11rem)] font-extrabold leading-[0.85] tracking-[-0.07em]">
                {view.rating.average.toFixed(1)}
              </p>
              <StarRating
                value={view.rating.average}
                className="mt-3 [&_svg]:h-5 [&_svg]:w-5"
              />
              <p className="text-zinc-400">
                {view.reviewCount}{" "}
                {view.reviewCount === 1 ? "review" : "reviews"}
              </p>
            </div>
          ) : (
            <p className={SUBTITLE}>
              {ratingSummaryText(view.rating, view.reviewCount)}
            </p>
          )}
          <p className="max-w-[24em] text-zinc-400">{REVIEWS_SOURCE_TEXT}</p>
          {children}
        </div>
        <div className="min-w-0 space-y-4">
          {view.reviews.length > 0 && (
            <ul className={REVIEW_GRID}>
              {view.reviews.map(({ seller, ...review }) => (
                <ReviewItem
                  key={review.id}
                  productId={productId}
                  review={managesProduct ? { ...review, seller } : review}
                  sellerName={sellerName}
                />
              ))}
            </ul>
          )}
          {view.nextCursor && (
            // A refresh that moves the first page's last review starts the continuation again.
            <MoreProductReviews
              key={view.nextCursor}
              productId={productId}
              sellerName={sellerName}
              firstIds={view.reviews.map((review) => review.id)}
              firstCursor={view.nextCursor}
            />
          )}
        </div>
      </div>
    </div>
  );
}
