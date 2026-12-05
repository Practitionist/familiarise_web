import "server-only";

import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  productRating,
  reviewerDisplayName,
  type ProductRating,
} from "@/lib/digital-products/review-display";

/** The product page shows this many reviews, newest first. */
export const PRODUCT_REVIEWS_SHOWN = 20;

/** One review as every viewer of the product page sees it; no user id or email leaves the server. */
export interface PublicProductReview {
  id: string;
  rating: number;
  body: string | null;
  authorName: string;
  createdAt: Date;
  edited: boolean;
  /** The seller's reply, unless staff removed it. */
  reply: { body: string; repliedAt: Date } | null;
}

/** What only the product's manager is shown about a review: their own report and a staff removal of their reply. */
export interface SellerReviewState {
  reported: boolean;
  replyRemoved: boolean;
}

export interface ProductReviewsView {
  rating: ProductRating | null;
  reviews: (PublicProductReview & { seller: SellerReviewState })[];
}

const REVIEW_SELECT = {
  id: true,
  rating: true,
  body: true,
  revisionNo: true,
  createdAt: true,
  replyBody: true,
  repliedAt: true,
  replyRemovedAt: true,
  reportedAt: true,
  buyer: { select: { name: true, erasedAt: true } },
} as const satisfies Prisma.DigitalProductReviewSelect;

/** Removed reviews are out of the list, the count and the average; a refunded buyer's review stays in all three. */
const liveReviews = (productId: string) =>
  ({
    productId,
    removedAt: null,
  }) satisfies Prisma.DigitalProductReviewWhereInput;

/** The product's average, count and newest reviews, in two reads issued together. */
export async function readProductReviews(
  productId: string,
): Promise<ProductReviewsView> {
  const where = liveReviews(productId);
  const [totals, rows] = await Promise.all([
    prisma.digitalProductReview.aggregate({
      where,
      _avg: { rating: true },
      _count: { _all: true },
    }),
    prisma.digitalProductReview.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: PRODUCT_REVIEWS_SHOWN,
      select: REVIEW_SELECT,
    }),
  ]);
  return {
    rating: productRating(totals._avg.rating, totals._count._all),
    reviews: rows.map((row) => ({
      id: row.id,
      rating: row.rating,
      body: row.body,
      authorName: reviewerDisplayName(row.buyer),
      createdAt: row.createdAt,
      edited: row.revisionNo > 1,
      reply:
        row.replyBody && row.repliedAt && !row.replyRemovedAt
          ? { body: row.replyBody, repliedAt: row.repliedAt }
          : null,
      seller: {
        reported: row.reportedAt !== null,
        replyRemoved: row.replyRemovedAt !== null,
      },
    })),
  };
}

/** Each listed product's rating from one grouped read; a product with no live review is absent. */
export async function readProductRatings(
  productIds: readonly string[],
): Promise<Map<string, ProductRating>> {
  if (productIds.length === 0) return new Map();
  const groups = await prisma.digitalProductReview.groupBy({
    by: ["productId"],
    where: { productId: { in: [...productIds] }, removedAt: null },
    _avg: { rating: true },
    _count: { _all: true },
  });
  const ratings = new Map<string, ProductRating>();
  for (const group of groups) {
    const rating = productRating(group._avg.rating, group._count._all);
    if (rating) ratings.set(group.productId, rating);
  }
  return ratings;
}

/** The seller's paid sales across all their products; free claims are not sales. */
export async function countSellerProductSales(seller: {
  consultantProfileId: string | null;
  organizationId: string | null;
}): Promise<number> {
  const product: Prisma.DigitalProductWhereInput | null =
    seller.consultantProfileId
      ? { consultantProfileId: seller.consultantProfileId }
      : seller.organizationId
        ? { organizationId: seller.organizationId, consultantProfileId: null }
        : null;
  if (!product) return 0;
  return prisma.digitalProductPurchase.count({
    where: { status: "SUCCEEDED", amountPaise: { gt: 0 }, product },
  });
}
