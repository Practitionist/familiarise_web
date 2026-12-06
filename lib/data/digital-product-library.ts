import "server-only";

import type { DigitalProductCategory } from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  readBuyerFiles,
  type BuyerFile,
  type RemovedBuyerFile,
} from "@/lib/digital-products/buyer-files";
import type { ProductSectionHeading } from "@/lib/digital-products/sections";
import {
  buyerReviewState,
  type BuyerReviewState,
} from "@/lib/digital-products/review-display";

/** One owned product in the buyer's library, with the files they can download now. */
export interface LibraryProduct extends BuyerReviewState {
  purchaseId: string;
  productId: string;
  slug: string;
  title: string;
  category: DigitalProductCategory;
  coverImagePath: string | null;
  creatorName: string | null;
  purchasedAt: Date;
  /** Claimed at ₹0: there is nothing to refund. */
  free: boolean;
  /** Paid and not yet played or downloaded. */
  refundable: boolean;
  takenDown: boolean;
  /** A file is new or updated since the buyer last downloaded it. */
  updated: boolean;
  files: BuyerFile[];
  /** Files the buyer had that the creator removed. */
  removed: RemovedBuyerFile[];
  /** The product's sections in order; the list shows only those holding a file. */
  sections: ProductSectionHeading[];
}

/** Every product the user holds a SUCCEEDED purchase of, newest purchase first. */
export async function readDigitalProductLibrary(
  userId: string,
): Promise<LibraryProduct[]> {
  const purchases = await prisma.digitalProductPurchase.findMany({
    relationLoadStrategy: "join",
    where: { buyerId: userId, status: "SUCCEEDED" },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      productId: true,
      createdAt: true,
      amountPaise: true,
      firstDownloadedAt: true,
      product: {
        select: {
          id: true,
          slug: true,
          title: true,
          category: true,
          coverImagePath: true,
          takenDownAt: true,
          consultantProfile: { select: { user: { select: { name: true } } } },
          organization: { select: { name: true } },
          reviews: {
            where: { buyerId: userId },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { rating: true, body: true, removedAt: true },
          },
        },
      },
    },
  });
  const views = await readBuyerFiles(purchases);
  return purchases.map(
    ({ id, createdAt, amountPaise, firstDownloadedAt, product }) => {
      const { files, removed, sections } = views.get(id) ?? {
        files: [],
        removed: [],
        sections: [],
      };
      return {
        purchaseId: id,
        productId: product.id,
        slug: product.slug,
        title: product.title,
        category: product.category,
        coverImagePath: product.coverImagePath,
        // The seller: the expert, or the organisation that owns the product.
        creatorName:
          product.consultantProfile?.user.name ??
          product.organization?.name ??
          null,
        purchasedAt: createdAt,
        free: amountPaise === 0,
        refundable: amountPaise > 0 && firstDownloadedAt === null,
        takenDown: product.takenDownAt !== null,
        updated: files.some((f) => f.badge !== null),
        files,
        removed,
        sections,
        ...buyerReviewState(
          product.reviews[0] ?? null,
          firstDownloadedAt !== null,
        ),
      };
    },
  );
}

/** A review the buyer wrote of a product they no longer hold, still theirs to edit or delete. */
export interface LapsedProductReview extends BuyerReviewState {
  productId: string;
  title: string;
}

/**
 * The buyer's reviews of products with no SUCCEEDED purchase of theirs left (refunded,
 * charged back, or a deleted free claim), off-sale and taken-down listings included, in one read.
 */
export async function readLapsedProductReviews(
  userId: string,
): Promise<LapsedProductReview[]> {
  const rows = await prisma.digitalProductReview.findMany({
    relationLoadStrategy: "join",
    where: {
      buyerId: userId,
      product: {
        purchases: { none: { buyerId: userId, status: "SUCCEEDED" } },
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 100,
    select: {
      rating: true,
      body: true,
      removedAt: true,
      product: { select: { id: true, title: true } },
    },
  });
  return rows.map(({ product, ...review }) => ({
    productId: product.id,
    title: product.title,
    ...buyerReviewState(review, false),
  }));
}
