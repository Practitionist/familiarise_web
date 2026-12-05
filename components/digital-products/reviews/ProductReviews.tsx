import type { ProductReviewsView } from "@/lib/data/digital-product-reviews";
import {
  REVIEWS_SOURCE_TEXT,
  ratingSummaryText,
} from "@/lib/digital-products/review-display";
import { StarRating } from "./StarRating";
import { SellerReviewControls } from "./SellerReviewControls";

const reviewDate = (date: Date) =>
  date.toLocaleDateString("en-IN", {
    dateStyle: "medium",
    timeZone: "Asia/Kolkata",
  });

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
          <span>{ratingSummaryText(view.rating)}</span>
        </p>
        <p className="text-xs text-muted-foreground">{REVIEWS_SOURCE_TEXT}</p>
      </div>
      {view.reviews.length > 0 && (
        <ul className="divide-y rounded-lg border text-sm">
          {view.reviews.map((review) => (
            <li key={review.id} className="space-y-2 p-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <StarRating value={review.rating} />
                <span className="font-medium text-foreground">
                  {review.authorName}
                </span>
                <span>{reviewDate(review.createdAt)}</span>
                {review.edited && <span>Edited</span>}
              </div>
              {review.body && (
                <p className="whitespace-pre-line break-words">{review.body}</p>
              )}
              {review.reply && (
                <div className="rounded-md bg-muted/50 p-2">
                  <p className="text-xs font-medium">Reply from {sellerName}</p>
                  <p className="whitespace-pre-line break-words text-muted-foreground">
                    {review.reply.body}
                  </p>
                </div>
              )}
              {managesProduct && (
                <SellerReviewControls
                  productId={productId}
                  reviewId={review.id}
                  reply={review.reply?.body ?? null}
                  replyRemoved={review.seller.replyRemoved}
                  reported={review.seller.reported}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
