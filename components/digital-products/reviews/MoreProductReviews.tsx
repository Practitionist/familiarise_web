"use client";

import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useMorePages } from "@/hooks/use-more-pages";
import { reviewsPageUrl } from "@/lib/digital-products/review-requests";
import { productReviewsPageResponseSchema } from "@/schemas/digital-product-reviews";
import { REVIEW_GRID, ReviewItem, type ReviewItemData } from "./ReviewItem";
import type { SellerReviewChange } from "./SellerReviewControls";

/** A loaded row after its seller's write; the page's refresh re-renders only the first page. */
function applySellerChange(
  review: ReviewItemData,
  change: SellerReviewChange,
): ReviewItemData {
  if (!review.seller) return review;
  if ("reported" in change) {
    return { ...review, seller: { ...review.seller, reported: true } };
  }
  return {
    ...review,
    reply: change.reply === null ? null : { body: change.reply },
  };
}

/** "Show more" under the first page of reviews: each press appends the next page. */
export function MoreProductReviews({
  productId,
  sellerName,
  firstIds,
  firstCursor,
}: Readonly<{
  productId: string;
  sellerName: string;
  /** The first page's ids; a page that repeats one drops it. */
  firstIds: string[];
  firstCursor: string;
}>) {
  const { more, setMore, cursor, busy, failed, load } =
    useMorePages<ReviewItemData>(firstIds, firstCursor, async (from) => {
      const res = await fetch(reviewsPageUrl(productId, from));
      const parsed = res.ok
        ? productReviewsPageResponseSchema.safeParse(await res.json())
        : null;
      if (!parsed?.success) return null;
      return {
        items: parsed.data.data.reviews,
        nextCursor: parsed.data.data.nextCursor,
      };
    });

  return (
    <>
      {more.length > 0 && (
        <ul className={REVIEW_GRID}>
          {more.map((review) => (
            <ReviewItem
              key={review.id}
              productId={productId}
              review={review}
              sellerName={sellerName}
              onSellerChange={(change) =>
                setMore((rows) =>
                  rows.map((row) =>
                    row.id === review.id ? applySellerChange(row, change) : row,
                  ),
                )
              }
            />
          ))}
        </ul>
      )}
      {failed && (
        <p className="text-sm text-muted-foreground">
          Couldn&apos;t load more reviews. Please try again.
        </p>
      )}
      {cursor && (
        <Button
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={() => void load(cursor)}
        >
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Show more reviews
        </Button>
      )}
    </>
  );
}
