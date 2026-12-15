import type {
  ProductReviewBody,
  ProductReviewReplyBody,
  ProductReviewReportBody,
} from "@/schemas/digital-product-reviews";

const productPath = (productId: string) =>
  `/api/digital-products/${encodeURIComponent(productId)}`;

/** The buyer's own review of a product: PUT creates or edits it, DELETE removes it. */
export function ownReviewUrl(productId: string): string {
  return `${productPath(productId)}/review`;
}

export function ownReviewRequest(
  productId: string,
  input: { rating: number; body: string },
): { url: string; body: ProductReviewBody } {
  return {
    url: ownReviewUrl(productId),
    body: { rating: input.rating, body: input.body.trim() || null },
  };
}

/** The seller's reply to one review: PUT writes or replaces it, DELETE clears it. */
export function reviewReplyUrl(productId: string, reviewId: string): string {
  return `${productPath(productId)}/reviews/${encodeURIComponent(reviewId)}/reply`;
}

export function reviewReplyRequest(
  productId: string,
  reviewId: string,
  text: string,
): { url: string; body: ProductReviewReplyBody } {
  return { url: reviewReplyUrl(productId, reviewId), body: { body: text } };
}

/** The seller's one report of a review. */
export function reviewReportRequest(
  productId: string,
  reviewId: string,
  reason: string,
): { url: string; body: ProductReviewReportBody } {
  return {
    url: `${productPath(productId)}/reviews/${encodeURIComponent(reviewId)}/report`,
    body: { reason },
  };
}

export type StaffReviewDoor = "remove" | "dismiss-report" | "remove-reply";

/** A staff door on one review; the operator's reason goes to the audit log. */
export function staffReviewRequest(
  reviewId: string,
  door: StaffReviewDoor,
  reason: string,
): { url: string; body: { reason: string } } {
  return {
    url: `/api/admin/digital-product-reviews/${encodeURIComponent(reviewId)}/${door}`,
    body: { reason: reason.trim() },
  };
}

/** The product page's next page of reviews after `cursor`. */
export function reviewsPageUrl(productId: string, cursor: string): string {
  return `${productPath(productId)}/reviews?cursor=${encodeURIComponent(cursor)}`;
}
