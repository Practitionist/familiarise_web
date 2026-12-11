"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { reviewsPageUrl } from "@/lib/digital-products/review-requests";
import { productReviewsPageResponseSchema } from "@/schemas/digital-product-reviews";
import { ReviewItem, type ReviewItemData } from "./ReviewItem";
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
  const [more, setMore] = useState<ReviewItemData[]>([]);
  const [cursor, setCursor] = useState<string | null>(firstCursor);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = async (from: string) => {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch(reviewsPageUrl(productId, from));
      const parsed = res.ok
        ? productReviewsPageResponseSchema.safeParse(await res.json())
        : null;
      if (!parsed?.success) {
        setFailed(true);
        return;
      }
      const { reviews, nextCursor } = parsed.data.data;
      setMore((shown) => {
        const seen = new Set([...firstIds, ...shown.map((r) => r.id)]);
        return [...shown, ...reviews.filter((r) => !seen.has(r.id))];
      });
      setCursor(nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {more.length > 0 && (
        <ul className="divide-y rounded-lg border text-sm">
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
          size="sm"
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
