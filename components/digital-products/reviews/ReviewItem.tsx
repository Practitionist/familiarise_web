import { StarRating } from "./StarRating";
import {
  SellerReviewControls,
  type SellerReviewChange,
} from "./SellerReviewControls";

/** One review as the product page lists it; `seller` is present only for the product's manager. */
export interface ReviewItemData {
  id: string;
  rating: number;
  body: string | null;
  authorName: string;
  createdAt: Date;
  edited: boolean;
  reply: { body: string } | null;
  seller?: { reported: boolean; replyRemoved: boolean };
}

const reviewDate = (date: Date) =>
  date.toLocaleDateString("en-IN", {
    dateStyle: "medium",
    timeZone: "Asia/Kolkata",
  });

export function ReviewItem({
  productId,
  review,
  sellerName,
  onSellerChange,
}: Readonly<{
  productId: string;
  review: ReviewItemData;
  sellerName: string;
  onSellerChange?: (change: SellerReviewChange) => void;
}>) {
  return (
    <li id={`review-${review.id}`} className="scroll-mt-24 space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <StarRating value={review.rating} />
        <span className="font-medium text-foreground">{review.authorName}</span>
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
      {review.seller && (
        <SellerReviewControls
          productId={productId}
          reviewId={review.id}
          reply={review.reply?.body ?? null}
          replyRemoved={review.seller.replyRemoved}
          reported={review.seller.reported}
          onChanged={onSellerChange}
        />
      )}
    </li>
  );
}
