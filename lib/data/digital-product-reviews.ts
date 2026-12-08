import "server-only";

import type { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { isId } from "@/schemas/common/id";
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

export type ReviewForViewer = PublicProductReview & {
  seller: SellerReviewState;
};

/** One page of reviews, newest first; `nextCursor` names where the next page starts. */
export interface ProductReviewsPage {
  reviews: ReviewForViewer[];
  nextCursor: string | null;
}

export interface ProductReviewsView extends ProductReviewsPage {
  rating: ProductRating | null;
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

type ReviewRow = Prisma.DigitalProductReviewGetPayload<{
  select: typeof REVIEW_SELECT;
}>;

function toReview(row: ReviewRow): ReviewForViewer {
  return {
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
  };
}

/** A page of rows; `last` is the page's last scanned review when a read one past the page found another. */
function toPage(
  rows: ReviewRow[],
  last: { createdAt: Date; id: string } | undefined,
): ProductReviewsPage {
  return {
    reviews: rows.map(toReview),
    nextCursor: last ? `${last.createdAt.getTime()}~${last.id}` : null,
  };
}

/** `<epoch ms>~<review id>`, as {@link toPage} writes it. */
export const reviewCursorSchema = z
  .string()
  .max(200)
  .regex(/^\d{1,15}~[^~\s]{1,100}$/)
  .transform((cursor) => {
    const [ms, id] = cursor.split("~");
    return { ms: Number(ms), id };
  })
  .refine(({ id }) => isId(id));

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
      take: PRODUCT_REVIEWS_SHOWN + 1,
      select: REVIEW_SELECT,
    }),
  ]);
  const shown = rows.slice(0, PRODUCT_REVIEWS_SHOWN);
  return {
    rating: productRating(totals._avg.rating, totals._count._all),
    ...toPage(shown, rows.length > shown.length ? shown.at(-1) : undefined),
  };
}

/** One live review of this product, in the list's shape; null for a removed one or another product's. */
export async function readProductReview(
  productId: string,
  reviewId: string,
): Promise<ReviewForViewer | null> {
  const row = await prisma.digitalProductReview.findFirst({
    where: { id: reviewId, ...liveReviews(productId) },
    select: REVIEW_SELECT,
  });
  return row ? toReview(row) : null;
}

/**
 * The page after the cursor's review, in the first page's order. Postgres compares the
 * cursor row's own microsecond timestamp; if that row is gone, the cursor's millisecond
 * rounded up stands in, which can repeat a review (callers drop seen ids) but never skips one.
 */
export async function readProductReviewsAfter(
  productId: string,
  cursor: string,
): Promise<ProductReviewsPage> {
  const after = reviewCursorSchema.parse(cursor);
  const ids = await prisma.$queryRaw<{ id: string; createdAt: Date }[]>`
    SELECT r."id", r."createdAt" FROM "DigitalProductReview" r
    WHERE r."productId" = ${productId} AND r."removedAt" IS NULL
      AND (r."createdAt", r."id") < (
        COALESCE(
          (SELECT c."createdAt" FROM "DigitalProductReview" c
            WHERE c."id" = ${after.id} AND c."productId" = ${productId}),
          to_timestamp(${after.ms + 1}::double precision / 1000)
        ),
        ${after.id}
      )
    ORDER BY r."createdAt" DESC, r."id" DESC
    LIMIT ${PRODUCT_REVIEWS_SHOWN + 1}`;
  const scanned = ids.slice(0, PRODUCT_REVIEWS_SHOWN);
  const pageIds = scanned.map((r) => r.id);
  if (pageIds.length === 0) return { reviews: [], nextCursor: null };
  const rows = await prisma.digitalProductReview.findMany({
    where: { id: { in: pageIds }, ...liveReviews(productId) },
    select: REVIEW_SELECT,
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  // The cursor comes from the scan, so a review deleted before the second read never ends the list.
  return toPage(
    pageIds.flatMap((id) => byId.get(id) ?? []),
    ids.length > scanned.length ? scanned.at(-1) : undefined,
  );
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
