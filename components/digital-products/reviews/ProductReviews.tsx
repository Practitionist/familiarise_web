import type { ProductReviewsView } from "@/lib/data/digital-product-reviews";
import {
  REVIEWS_SOURCE_TEXT,
  ratingSummaryText,
} from "@/lib/digital-products/review-display";
import { StarRating } from "./StarRating";
import { ReviewItem } from "./ReviewItem";
import { MoreProductReviews } from "./MoreProductReviews";

/** The product page's reviews for every viewer; the product's manager also gets reply and report. */
export function ProductReviews({
  productId,
  view,
  sellerName,
  managesProduct,
}: Readonly<{
  productId: string;
  view: ProductReviewsView;
  sellerName: string;
  managesProduct: boolean;
}>) {
  return (
    <section className="space-y-3" aria-labelledby="product-reviews">
      <div className="space-y-1">
        <h2 id="product-reviews" className="text-sm font-semibold">
          Reviews
        </h2>
        <p className="flex items-center gap-2 text-sm">
          {view.rating && <StarRating value={view.rating.average} />}
          <span>{ratingSummaryText(view.rating, view.reviewCount)}</span>
        </p>
        <p className="text-xs text-muted-foreground">{REVIEWS_SOURCE_TEXT}</p>
      </div>
      {view.reviews.length > 0 && (
        <ul className="divide-y rounded-lg border text-sm">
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
    </section>
  );
}
