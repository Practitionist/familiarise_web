/**
 * Sections, recorded prices and reviews of a digital product on real Postgres:
 * the sidecar CHECKs, the one-review keys, and what a deleted section or a
 * deleted free claim leaves behind.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import { seedLearner, seedHost } from "./booking/harness";
import { DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE } from "@/lib/payments/pricing/floors";

async function seedProduct() {
  const host = await seedHost();
  return prisma.digitalProduct.create({
    data: {
      expertProfileId: host.expertProfileId,
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: BigInt(0),
    },
    select: { id: true },
  });
}

/** A free claim: no gateway order, so erasure may delete it. */
function seedClaim(productId: string, buyerId: string) {
  return prisma.digitalProductPurchase.create({
    data: {
      productId,
      buyerId,
      amountPaise: BigInt(0),
      status: "SUCCEEDED",
      firstDownloadedAt: new Date(),
    },
    select: { id: true },
  });
}

async function seedReviewable() {
  const product = await seedProduct();
  const buyer = await seedLearner();
  const purchase = await seedClaim(product.id, buyer.userId);
  return {
    productId: product.id,
    buyerId: buyer.userId,
    purchaseId: purchase.id,
  };
}

function review(
  base: { productId: string; buyerId: string; purchaseId: string | null },
  data: Partial<Prisma.DigitalProductReviewUncheckedCreateInput> = {},
) {
  return prisma.digitalProductReview.create({
    data: { ...base, rating: 4, ...data },
    select: { id: true },
  });
}

describe("digital product sections", () => {
  it("leaves a deleted section's files in the product, outside any section", async () => {
    const product = await seedProduct();
    const section = await prisma.digitalProductSection.create({
      data: { productId: product.id, title: "Week 1" },
      select: { id: true },
    });
    const asset = await prisma.digitalProductAsset.create({
      data: {
        productId: product.id,
        sectionId: section.id,
        storageKey: `products/${product.id}/${randomUUID()}.pdf`,
        originalName: "notes.pdf",
        mimeType: "application/pdf",
        sizeBytes: BigInt(1024),
        status: "VERIFIED",
      },
      select: { id: true },
    });

    await prisma.digitalProductSection.delete({ where: { id: section.id } });

    await expect(
      prisma.digitalProductAsset.findUniqueOrThrow({
        where: { id: asset.id },
        select: { sectionId: true, productId: true },
      }),
    ).resolves.toEqual({ sectionId: null, productId: product.id });
  }, 30_000);
});

describe("digital_product_price_change_free_or_min_paid", () => {
  it("records a free price or one at the ₹1 floor, and nothing between", async () => {
    const product = await seedProduct();
    const record = (pricePaise: number) =>
      prisma.digitalProductPriceChange.create({
        data: { productId: product.id, pricePaise: BigInt(pricePaise) },
        select: { pricePaise: true },
      });
    await expect(record(0)).resolves.toHaveProperty("pricePaise", 0);
    await expect(record(100)).resolves.toHaveProperty("pricePaise", 100);
    await expect(record(99)).rejects.toThrow(
      /digital_product_price_change_free_or_min_paid/,
    );
    await expect(record(-100)).rejects.toThrow(
      /digital_product_price_change_free_or_min_paid/,
    );
  }, 30_000);
});

describe("digital_product_price_free_or_min_paid", () => {
  it("takes a free product or one at the lowest price, and nothing between", async () => {
    const product = await seedProduct();
    const price = (pricePaise: number) =>
      prisma.digitalProduct.update({
        where: { id: product.id },
        data: { pricePaise: BigInt(pricePaise) },
        select: { pricePaise: true },
      });
    const lowest = DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE;
    await expect(price(lowest)).resolves.toHaveProperty("pricePaise", lowest);
    await expect(price(0)).resolves.toHaveProperty("pricePaise", 0);
    await expect(price(lowest - 1)).rejects.toThrow(
      /digital_product_price_free_or_min_paid/,
    );
  }, 30_000);
});

describe("digital product reviews", () => {
  it("takes a rating of one to five stars and refuses any other", async () => {
    const base = await seedReviewable();
    await expect(review(base, { rating: 0 })).rejects.toThrow(
      /digital_product_review_rating_range/,
    );
    await expect(review(base, { rating: 6 })).rejects.toThrow(
      /digital_product_review_rating_range/,
    );
    const { id } = await review(base, { rating: 5 });
    await expect(
      prisma.digitalProductReviewRevision.create({
        data: { reviewId: id, revisionNo: 1, rating: 0 },
      }),
    ).rejects.toThrow(/digital_product_review_revision_rating_range/);
    await expect(
      prisma.digitalProductReviewRevision.create({
        data: { reviewId: id, revisionNo: 1, rating: 1 },
        select: { revisionNo: true },
      }),
    ).resolves.toEqual({ revisionNo: 1 });
  }, 30_000);

  it("holds one review per buyer and product", async () => {
    const base = await seedReviewable();
    await review(base);
    await expect(review({ ...base, purchaseId: null })).rejects.toThrow(
      /Unique constraint/,
    );
    await expect(review(base)).rejects.toThrow(/Unique constraint/);
  }, 30_000);

  it("takes only the reviewer's own purchase of the reviewed product", async () => {
    const mine = await seedReviewable();
    // Each mismatch names a fresh, unreviewed purchase, so only the purchase rule can refuse it.
    const otherBuyer = await seedLearner();
    const sameProductOtherBuyer = await seedClaim(
      mine.productId,
      otherBuyer.userId,
    );
    const otherProduct = await seedProduct();
    const otherProductSameBuyer = await seedClaim(
      otherProduct.id,
      mine.buyerId,
    );
    const stranger = await seedReviewable();
    for (const purchaseId of [
      sameProductOtherBuyer.id,
      otherProductSameBuyer.id,
      stranger.purchaseId,
    ]) {
      await expect(review({ ...mine, purchaseId })).rejects.toThrow(
        /digital_product_review_purchase_matches/,
      );
    }
    await expect(
      prisma.digitalProductReview.count({
        where: { productId: mine.productId, buyerId: mine.buyerId },
      }),
    ).resolves.toBe(0);

    const { id } = await review(mine);
    await expect(
      prisma.digitalProductReview.update({
        where: { id },
        data: { purchaseId: stranger.purchaseId },
      }),
    ).rejects.toThrow(/digital_product_review_purchase_matches/);
    await expect(
      prisma.digitalProductReview.update({
        where: { id },
        data: { buyerId: otherBuyer.userId },
      }),
    ).rejects.toThrow(/digital_product_review_purchase_matches/);
    await expect(
      prisma.digitalProductReview.findUniqueOrThrow({
        where: { id },
        select: { purchaseId: true, buyerId: true, productId: true },
      }),
    ).resolves.toEqual(mine);
  }, 30_000);

  it("keeps the review when its free claim is deleted", async () => {
    const base = await seedReviewable();
    const { id } = await review(base, { body: "Clear and useful." });

    await prisma.digitalProductPurchase.delete({
      where: { id: base.purchaseId },
    });

    await expect(
      prisma.digitalProductReview.findUniqueOrThrow({
        where: { id },
        select: { purchaseId: true, rating: true, body: true },
      }),
    ).resolves.toEqual({
      purchaseId: null,
      rating: 4,
      body: "Clear and useful.",
    });
  }, 30_000);

  it("refuses a staff removal with no reason, and a reason with no removal", async () => {
    const base = await seedReviewable();
    const { id } = await review(base);
    const update = (data: Prisma.DigitalProductReviewUncheckedUpdateInput) =>
      prisma.digitalProductReview.update({ where: { id }, data });
    await expect(update({ removedAt: new Date() })).rejects.toThrow(
      /digital_product_review_state/,
    );
    await expect(update({ removalReason: "Spam" })).rejects.toThrow(
      /digital_product_review_state/,
    );
    await expect(
      update({ removedAt: new Date(), removalReason: "Spam" }),
    ).resolves.toHaveProperty("id", id);
  }, 30_000);

  it("keeps a reply and a report with their timestamps", async () => {
    const base = await seedReviewable();
    const { id } = await review(base);
    const update = (data: Prisma.DigitalProductReviewUncheckedUpdateInput) =>
      prisma.digitalProductReview.update({ where: { id }, data });
    const now = new Date();
    for (const half of [
      { replyBody: "Thank you." },
      { repliedAt: now },
      { replyRemovedAt: now },
      { reportReason: "Abusive language" },
      { reportedAt: now },
      { reportResolvedAt: now },
    ]) {
      await expect(update(half)).rejects.toThrow(
        /digital_product_review_state/,
      );
    }
    await expect(
      update({
        replyBody: "Thank you.",
        repliedAt: now,
        replyRemovedAt: now,
        reportReason: "Abusive language",
        reportedAt: now,
        reportResolvedAt: now,
      }),
    ).resolves.toHaveProperty("id", id);
  }, 30_000);
});
