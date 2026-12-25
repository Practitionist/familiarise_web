import "server-only";

import prisma from "@/lib/prisma";
import { readProductReviews } from "@/lib/data/digital-product-reviews";
import { lineageDisplayNames } from "@/lib/digital-products/lineage";
import { isId } from "@/schemas/common/id";

/** One expert's products with their file and buyer counts, newest first. */
export function readExpertProducts(expertProfileId: string) {
  return prisma.digitalProduct.findMany({
    relationLoadStrategy: "join",
    where: { expertProfileId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      title: true,
      slug: true,
      category: true,
      pricePaise: true,
      status: true,
      takenDownAt: true,
      publishedAt: true,
      createdAt: true,
      _count: {
        select: {
          assets: { where: { status: "VERIFIED" } },
          purchases: { where: { status: "SUCCEEDED" } },
        },
      },
    },
  });
}

/** Rejected uploads listed under the live files, newest first. */
const REJECTED_LISTED = 10;

const FILE_SELECT = {
  id: true,
  lineageId: true,
  version: true,
  originalName: true,
  mimeType: true,
  sizeBytes: true,
  durationSeconds: true,
  status: true,
  rejectReason: true,
  section: { select: { title: true } },
} as const;

/**
 * One product's page for the expert who owns it: the listing, its files, what
 * it sold and its reviews. Null for any other id, an organisation's included.
 * The caller has already refused anyone but that expert.
 */
export async function readOwnerProduct(
  productId: string,
  expertProfileId: string,
) {
  if (!isId(productId)) return null;
  const product = await prisma.digitalProduct.findFirst({
    relationLoadStrategy: "join",
    where: { id: productId, expertProfileId },
    select: {
      id: true,
      title: true,
      subtitle: true,
      slug: true,
      description: true,
      category: true,
      pricePaise: true,
      status: true,
      coverImagePath: true,
      takenDownAt: true,
      takedownReason: true,
      assets: {
        where: { status: { in: ["PENDING", "VERIFIED", "REJECTED"] } },
        orderBy: [{ order: "asc" }, { createdAt: "asc" }],
        select: FILE_SELECT,
      },
    },
  });
  if (!product) return null;

  const live = product.assets.filter((a) => a.status !== "REJECTED");
  const rejected = product.assets
    .filter((a) => a.status === "REJECTED")
    .slice(-REJECTED_LISTED)
    .reverse();
  const files = [...live, ...rejected];
  const [nameOf, sold, refunded, downloads, reviews] = await Promise.all([
    lineageDisplayNames(prisma, files),
    prisma.digitalProductPurchase.aggregate({
      where: { productId, status: "SUCCEEDED" },
      _count: { _all: true },
      _sum: { amountPaise: true },
    }),
    // A fully refunded sale is no longer SUCCEEDED; this takes off part refunds.
    prisma.refund.aggregate({
      where: {
        status: "SUCCEEDED",
        payment: {
          digitalProductPurchase: { is: { productId, status: "SUCCEEDED" } },
        },
      },
      _sum: { amountPaise: true },
    }),
    prisma.digitalProductDownload.count({
      where: { isStreamed: false, purchase: { productId } },
    }),
    readProductReviews(productId),
  ]);
  const { assets: _assets, ...listing } = product;
  return {
    ...listing,
    files: files.map((file) => ({ ...file, name: nameOf(file) })),
    liveFileCount: live.length,
    numbers: {
      buyers: sold._count._all,
      // Aggregates skip the client's money mapping and come back as BigInt.
      salesPaise:
        Number(sold._sum.amountPaise ?? 0) -
        Number(refunded._sum.amountPaise ?? 0),
      downloads,
    },
    reviews,
  };
}

export type OwnerProduct = NonNullable<
  Awaited<ReturnType<typeof readOwnerProduct>>
>;
