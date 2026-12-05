/**
 * Product reviews on real Postgres: the insert proves the buyer's opened,
 * SUCCEEDED purchase of this product in its own statement; two creates leave
 * one row; an edit keeps the old version; a seller's reply or report never
 * reaches another product's review; and a buyer's erasure keeps their review
 * under "Deleted user".
 */
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import {
  clearReviewReply,
  reportReview,
  writeOwnReview,
  writeReviewReply,
} from "../../lib/digital-products/reviews";
import { scrubDigitalProductsTx } from "../../lib/digital-products/erasure";
import {
  countSellerProductSales,
  readProductRatings,
  readProductReviews,
} from "../../lib/data/digital-product-reviews";
import { seedConsultee, seedHost } from "./booking/harness";

jest.mock("server-only", () => ({}));

async function seedProduct() {
  const host = await seedHost();
  const product = await prisma.digitalProduct.create({
    data: {
      consultantProfileId: host.consultantProfileId,
      title: "Reviewed product",
      slug: `db-review-${randomUUID()}`,
      description: "A product buyers review.",
      category: "DOCUMENT",
      pricePaise: BigInt(50_000),
      status: "PUBLISHED",
    },
    select: { id: true, slug: true, consultantProfileId: true },
  });
  return product;
}

function seedPurchase(
  productId: string,
  buyerId: string,
  data: {
    status?: "PENDING" | "SUCCEEDED" | "FAILED" | "REFUNDED";
    opened?: boolean;
    amountPaise?: number;
  } = {},
) {
  const amountPaise = data.amountPaise ?? 50_000;
  return prisma.digitalProductPurchase.create({
    data: {
      productId,
      buyerId,
      amountPaise: BigInt(amountPaise),
      // A paid purchase always has a gateway order; a free claim never does.
      gatewayOrderId: amountPaise > 0 ? `order_${randomUUID()}` : null,
      status: data.status ?? "SUCCEEDED",
      firstDownloadedAt: data.opened === false ? null : new Date(),
    },
    select: { id: true },
  });
}

const write = (
  productId: string,
  buyerId: string,
  rating = 4,
  body: string | null = "Useful",
) => writeOwnReview({ productId, buyerId, rating, body });

const reviewsOf = (productId: string) =>
  prisma.digitalProductReview.findMany({
    where: { productId },
    select: { id: true, purchaseId: true, rating: true, revisionNo: true },
  });

describe("the review insert proves an opened purchase in its own statement", () => {
  it.each([
    ["no purchase", null],
    ["a PENDING purchase", { status: "PENDING" as const }],
    ["a FAILED purchase", { status: "FAILED" as const }],
    ["a SUCCEEDED purchase never opened", { opened: false }],
    ["a REFUNDED purchase", { status: "REFUNDED" as const }],
  ])("refuses %s and writes no row", async (_case, purchase) => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    if (purchase) await seedPurchase(product.id, buyer.userId, purchase);
    await expect(write(product.id, buyer.userId)).resolves.toEqual({
      outcome: "not_eligible",
    });
    await expect(reviewsOf(product.id)).resolves.toEqual([]);
  });

  it("refuses a purchase of another product and another buyer's purchase", async () => {
    const product = await seedProduct();
    const other = await seedProduct();
    const buyer = await seedConsultee();
    const stranger = await seedConsultee();
    await seedPurchase(other.id, buyer.userId);
    await seedPurchase(product.id, stranger.userId);
    await expect(write(product.id, buyer.userId)).resolves.toEqual({
      outcome: "not_eligible",
    });
    await expect(reviewsOf(product.id)).resolves.toEqual([]);
  });

  it("creates after the first open, linked to that purchase", async () => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    const purchase = await seedPurchase(product.id, buyer.userId);
    const written = await write(product.id, buyer.userId, 5);
    expect(written.outcome).toBe("created");
    await expect(reviewsOf(product.id)).resolves.toEqual([
      expect.objectContaining({
        purchaseId: purchase.id,
        rating: 5,
        revisionNo: 1,
      }),
    ]);
  });

  it("leaves one row after two concurrent creates", async () => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    await seedPurchase(product.id, buyer.userId);
    const results = await Promise.all([
      write(product.id, buyer.userId, 3, "First"),
      write(product.id, buyer.userId, 5, "Second"),
    ]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["created", "edited"]);
    await expect(reviewsOf(product.id)).resolves.toHaveLength(1);
  });
});

describe("editing a review", () => {
  it("keeps the old rating and text under the old number; an unchanged save writes nothing", async () => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    await seedPurchase(product.id, buyer.userId);
    await write(product.id, buyer.userId, 4, "Good");
    await expect(
      write(product.id, buyer.userId, 2, "Worse on reread"),
    ).resolves.toMatchObject({
      outcome: "edited",
    });
    await expect(
      write(product.id, buyer.userId, 2, "Worse on reread"),
    ).resolves.toMatchObject({
      outcome: "unchanged",
    });
    const review = await prisma.digitalProductReview.findFirstOrThrow({
      where: { productId: product.id },
      select: {
        rating: true,
        body: true,
        revisionNo: true,
        editedAt: true,
        revisions: { select: { revisionNo: true, rating: true, body: true } },
      },
    });
    expect(review).toMatchObject({
      rating: 2,
      body: "Worse on reread",
      revisionNo: 2,
    });
    expect(review.editedAt).not.toBeNull();
    expect(review.revisions).toEqual([
      { revisionNo: 1, rating: 4, body: "Good" },
    ]);
  });

  it("lets a buyer whose purchase was refunded edit the review they have", async () => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    const purchase = await seedPurchase(product.id, buyer.userId);
    await write(product.id, buyer.userId, 5);
    await prisma.digitalProductPurchase.update({
      where: { id: purchase.id },
      data: { status: "REFUNDED" },
    });
    await expect(write(product.id, buyer.userId, 3)).resolves.toMatchObject({
      outcome: "edited",
    });
  });

  it("refuses to edit a staff-removed review", async () => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    await seedPurchase(product.id, buyer.userId);
    await write(product.id, buyer.userId, 1, "Abuse");
    await prisma.digitalProductReview.updateMany({
      where: { productId: product.id },
      data: { removedAt: new Date(), removalReason: "Abusive language" },
    });
    await expect(write(product.id, buyer.userId, 5, "Nice")).resolves.toEqual({
      outcome: "removed",
    });
  });
});

describe("the seller's reply and report", () => {
  async function reviewed() {
    const product = await seedProduct();
    const other = await seedProduct();
    const buyer = await seedConsultee();
    await seedPurchase(other.id, buyer.userId);
    const written = await write(other.id, buyer.userId, 2, "Meh");
    if (written.outcome !== "created") throw new Error("seed failed");
    return {
      productId: product.id,
      otherReviewId: written.reviewId,
      otherId: other.id,
    };
  }

  it("never touches another product's review", async () => {
    const { productId, otherReviewId } = await reviewed();
    const target = { productId, reviewId: otherReviewId };
    await expect(
      writeReviewReply(prisma, { ...target, body: "Thanks" }),
    ).resolves.toBe("not_found");
    await expect(clearReviewReply(prisma, target)).resolves.toBe("not_found");
    await expect(
      reportReview(prisma, { ...target, reason: "This is not a real buyer" }),
    ).resolves.toBe("not_found");
    await expect(
      prisma.digitalProductReview.findUniqueOrThrow({
        where: { id: otherReviewId },
        select: { replyBody: true, reportedAt: true },
      }),
    ).resolves.toEqual({ replyBody: null, reportedAt: null });
  });

  it("reports once, and refuses a reply after staff removed the earlier one", async () => {
    const { otherId, otherReviewId } = await reviewed();
    const target = { productId: otherId, reviewId: otherReviewId };
    await expect(
      reportReview(prisma, { ...target, reason: "Not about the product" }),
    ).resolves.toBe("done");
    await expect(
      reportReview(prisma, { ...target, reason: "Reporting it again" }),
    ).resolves.toBe("conflict");
    await expect(
      writeReviewReply(prisma, { ...target, body: "Sorry to hear" }),
    ).resolves.toBe("done");
    await prisma.digitalProductReview.update({
      where: { id: otherReviewId },
      data: { replyRemovedAt: new Date() },
    });
    await expect(
      writeReviewReply(prisma, { ...target, body: "Again" }),
    ).resolves.toBe("reply_removed");
    await expect(clearReviewReply(prisma, target)).resolves.toBe(
      "reply_removed",
    );
  });
});

describe("the public read", () => {
  it("leaves removed reviews out of the list, count and average, keeps a refunded buyer's, and hides a removed reply", async () => {
    const product = await seedProduct();
    const named = await seedConsultee();
    await prisma.user.update({
      where: { id: named.userId },
      data: { name: "Priya Sharma" },
    });
    const refunded = await seedConsultee();
    const removed = await seedConsultee();
    for (const [buyer, rating] of [
      [named, 5],
      [refunded, 4],
      [removed, 1],
    ] as const) {
      await seedPurchase(product.id, buyer.userId);
      await write(product.id, buyer.userId, rating, `Rated ${rating}`);
    }
    // A third live review makes the average 4.333..., shown as 4.3.
    const third = await seedConsultee();
    await seedPurchase(product.id, third.userId);
    await write(product.id, third.userId, 4, null);
    await prisma.digitalProductPurchase.updateMany({
      where: { productId: product.id, buyerId: refunded.userId },
      data: { status: "REFUNDED" },
    });
    await prisma.digitalProductReview.updateMany({
      where: { productId: product.id, buyerId: removed.userId },
      data: { removedAt: new Date(), removalReason: "Abusive language" },
    });
    await prisma.digitalProductReview.updateMany({
      where: { productId: product.id, buyerId: named.userId },
      data: {
        replyBody: "Rude reply",
        repliedAt: new Date(),
        replyRemovedAt: new Date(),
      },
    });

    const page = await readProductReviews(product.id);
    expect(page.rating).toEqual({ average: 4.3, count: 3 });
    expect(page.reviews.map((r) => r.body)).toHaveLength(3);
    expect(page.reviews.map((r) => r.body)).toEqual(
      expect.arrayContaining([null, "Rated 4", "Rated 5"]),
    );
    const priya = page.reviews.find((r) => r.body === "Rated 5");
    expect(priya).toMatchObject({ authorName: "Priya S.", reply: null });
    expect(JSON.stringify(page)).not.toMatch(/Abusive|Rude reply|@|buyerId/);
    await expect(readProductRatings([product.id])).resolves.toEqual(
      new Map([[product.id, { average: 4.3, count: 3 }]]),
    );
  });

  it("counts the seller's paid SUCCEEDED purchases across their products only", async () => {
    const first = await seedProduct();
    const second = await prisma.digitalProduct.create({
      data: {
        consultantProfileId: first.consultantProfileId,
        title: "Second product",
        slug: `db-review-${randomUUID()}`,
        description: "Another product of the same seller.",
        category: "DOCUMENT",
        pricePaise: BigInt(0),
      },
      select: { id: true },
    });
    const elsewhere = await seedProduct();
    const buyers = await Promise.all(
      [1, 2, 3, 4, 5].map(() => seedConsultee()),
    );
    await seedPurchase(first.id, buyers[0].userId);
    await seedPurchase(second.id, buyers[1].userId);
    await seedPurchase(second.id, buyers[2].userId, { amountPaise: 0 });
    await seedPurchase(first.id, buyers[3].userId, { status: "REFUNDED" });
    await seedPurchase(first.id, buyers[4].userId, {
      status: "PENDING",
      opened: false,
    });
    await seedPurchase(elsewhere.id, buyers[0].userId);
    const seller = {
      consultantProfileId: first.consultantProfileId,
      organizationId: null,
    };
    await expect(countSellerProductSales(seller)).resolves.toBe(2);
  });
});

describe("a reviewer's erasure", () => {
  it("deletes the free claim, keeps the review unlinked, names the product for purging and shows a deleted user", async () => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    const claim = await seedPurchase(product.id, buyer.userId, {
      amountPaise: 0,
    });
    await write(product.id, buyer.userId, 5, "Loved it");

    const purge = await prisma.$transaction((tx) =>
      scrubDigitalProductsTx(tx, buyer.userId, new Date()),
    );
    // The scrub's own pseudonym; the public read must not show it.
    await prisma.user.update({
      where: { id: buyer.userId },
      data: { name: "Erased User abc123", erasedAt: new Date() },
    });

    expect(purge).toContainEqual(
      expect.objectContaining({
        slug: product.slug,
        consultantProfileId: product.consultantProfileId,
      }),
    );
    await expect(
      prisma.digitalProductPurchase.count({ where: { id: claim.id } }),
    ).resolves.toBe(0);
    await expect(reviewsOf(product.id)).resolves.toEqual([
      expect.objectContaining({ purchaseId: null, rating: 5 }),
    ]);
    const page = await readProductReviews(product.id);
    expect(page.rating).toEqual({ average: 5, count: 1 });
    expect(page.reviews.map((r) => r.authorName)).toEqual(["Deleted user"]);
  });
});
