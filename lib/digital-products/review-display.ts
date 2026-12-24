/** Product review wording and shapes shared by the server readers and the client controls. */

import { z } from "zod";
import {
  ERASED_REVIEWER_NAME,
  publicReviewerName,
} from "@/lib/data/review-privacy";
import {
  MIN_DISTINCT_REVIEWERS,
  NOT_ENOUGH_RATINGS,
} from "@/lib/reviews-display";
import type {
  ProductReviewsView,
  ReviewForViewer,
} from "@/lib/data/digital-product-reviews";

/** The buyer's own review as their controls see it; a staff removal hides the form. */
export interface OwnProductReview {
  rating: number;
  body: string | null;
  removed: boolean;
}

/** What a buyer's rating control renders: their review, and whether they may write one. */
export interface BuyerReviewState {
  review: OwnProductReview | null;
  canReview: boolean;
}

/**
 * A buyer may write once they have opened the product; a review they have stays
 * editable after a refund, and a staff-removed one stays closed.
 */
export function buyerReviewState(
  row: { rating: number; body: string | null; removedAt: Date | null } | null,
  opened: boolean,
): BuyerReviewState {
  if (!row) return { review: null, canReview: opened };
  const removed = row.removedAt !== null;
  return {
    review: { rating: row.rating, body: row.body, removed },
    canReview: !removed,
  };
}

/** "Priya S." from "Priya Sharma"; a one-word name as it is; an erased author is "Deleted user". */
export function reviewerDisplayName(author: {
  name: string;
  erasedAt: Date | null;
}): string {
  if (author.erasedAt) return ERASED_REVIEWER_NAME;
  return publicReviewerName(author.name) || "Buyer";
}

/** A product's published star average (to one decimal) and the reviews it rests on. */
export interface ProductRating {
  average: number;
  count: number;
}

/** Null until `MIN_DISTINCT_REVIEWERS` buyers have reviewed; a buyer holds one review per product. */
export function productRating(
  avg: number | null,
  count: number,
): ProductRating | null {
  if (avg === null || count < MIN_DISTINCT_REVIEWERS) return null;
  return { average: Math.round(avg * 10) / 10, count };
}

/** "4.6 · 12 reviews"; before the average publishes, "Not enough ratings yet" and how many are listed. */
export function ratingSummaryText(
  rating: ProductRating | null,
  reviewCount: number,
): string {
  const lead = rating ? rating.average.toFixed(1) : NOT_ENOUGH_RATINGS;
  if (reviewCount === 0) return lead;
  return `${lead} · ${reviewCount} ${reviewCount === 1 ? "review" : "reviews"}`;
}

/** " · 1,204 product sales" on the seller line; nothing before the first paid sale. */
export function sellerSalesText(sales: number): string {
  if (sales < 1) return "";
  return ` · ${sales.toLocaleString("en-IN")} product ${sales === 1 ? "sale" : "sales"}`;
}

export const REVIEW_NOT_OPENED_TEXT =
  "You can rate this after you first play or download a file.";
export const REVIEW_REMOVED_TEXT = "Your review was removed by our team.";
export const REVIEWS_SOURCE_TEXT =
  "Reviews come from buyers who have opened this product.";

/** `?review=` on the product page, as a new-review bell writes it: a review id, or nothing. */
export const pinnedReviewParamSchema = z.string().trim().min(1).max(100);

/** The first page with the linked review on top when the page does not already hold it. */
export function withPinnedReview(
  view: ProductReviewsView,
  pinned: ReviewForViewer | null,
): ProductReviewsView {
  if (!pinned || view.reviews.some((review) => review.id === pinned.id)) {
    return view;
  }
  return { ...view, reviews: [pinned, ...view.reviews] };
}
