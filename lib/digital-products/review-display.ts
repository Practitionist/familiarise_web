/** Product review wording and shapes shared by the server readers and the client controls. */

import * as z from "zod";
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
  if (author.erasedAt) return "Deleted user";
  const words = author.name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "Buyer";
  if (words.length === 1) return words[0];
  return `${words[0]} ${words[words.length - 1].charAt(0).toUpperCase()}.`;
}

/** A product's star average (to one decimal) and review count; null before the first review. */
export interface ProductRating {
  average: number;
  count: number;
}

export function productRating(
  avg: number | null,
  count: number,
): ProductRating | null {
  if (count === 0 || avg === null) return null;
  return { average: Math.round(avg * 10) / 10, count };
}

/** "4.6 · 12 reviews"; "No reviews yet" before the first. */
export function ratingSummaryText(rating: ProductRating | null): string {
  if (!rating) return "No reviews yet";
  return `${rating.average.toFixed(1)} · ${rating.count} ${
    rating.count === 1 ? "review" : "reviews"
  }`;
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
