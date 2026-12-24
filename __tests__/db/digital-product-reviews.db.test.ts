/**
 * Product reviews on real Postgres: the insert proves the buyer's opened,
 * SUCCEEDED purchase of this product in its own statement; two creates leave
 * one row; an edit keeps the old version; a seller's reply or report never
 * reaches another product's review; and a buyer's erasure keeps their review
 * under "Deleted user".
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import {
  clearReviewReply,
  deleteOwnReview,
  reportReview,
  writeOwnReview,
  writeReviewReply,
} from "../../lib/digital-products/reviews";
import { scrubDigitalProductsTx } from "../../lib/digital-products/erasure";
import {
  countSellerProductSales,
  readProductRatings,
  readProductReviews,
  readProductReviewsAfter,
} from "../../lib/data/digital-product-reviews";
import { readProductDetail } from "../../lib/backoffice/products-read";
import { readLapsedProductReviews } from "../../lib/data/digital-product-library";
import { GET as getReviewsPage } from "../../app/api/digital-products/[productId]/reviews/route";
import { seedConsultee, seedHost } from "./booking/harness";

vi.mock("server-only", () => ({}));
let mockSessionUser: { id: string; expertProfileId: string } | null =
  vi.hoisted(() => null);
vi.mock("../../lib/auth-server", () => ({
  getOptionalSession: async () =>
    mockSessionUser ? { user: mockSessionUser } : null,
}));

async function seedProduct() {
  const host = await seedHost();
  const product = await prisma.digitalProduct.create({
    data: {
      expertProfileId: host.expertProfileId,
      title: "Reviewed product",
      slug: `db-review-${randomUUID()}`,
      description: "A product buyers review.",
      category: "DOCUMENT",
      pricePaise: BigInt(50_000),
      status: "PUBLISHED",
    },
    select: { id: true, slug: true, expertProfileId: true },
  });
  return { ...product, hostUserId: host.userId };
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
        // uuidv7(): the version digit is 7.
        id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/),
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
  it("leaves removed reviews out of the list, count and average, keeps a refunded buyer's, hides a removed reply, and publishes the average from five buyers", async () => {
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
    expect(page.rating).toBeNull();
    expect(page.reviewCount).toBe(3);
    expect(page.reviews.map((r) => r.body)).toHaveLength(3);
    expect(page.reviews.map((r) => r.body)).toEqual(
      expect.arrayContaining([null, "Rated 4", "Rated 5"]),
    );
    const priya = page.reviews.find((r) => r.body === "Rated 5");
    expect(priya).toMatchObject({ authorName: "Priya S.", reply: null });
    expect(JSON.stringify(page)).not.toMatch(/Abusive|Rude reply|@|buyerId/);
    await expect(readProductRatings([product.id])).resolves.toEqual(new Map());

    // Two more live reviews make five: 5, 4, 4, 4 and 4 average 4.2.
    for (let i = 0; i < 2; i += 1) {
      const buyer = await seedConsultee();
      await seedPurchase(product.id, buyer.userId);
      await write(product.id, buyer.userId, 4, null);
    }
    await expect(readProductReviews(product.id)).resolves.toMatchObject({
      rating: { average: 4.2, count: 5 },
      reviewCount: 5,
    });
    await expect(readProductRatings([product.id])).resolves.toEqual(
      new Map([[product.id, { average: 4.2, count: 5 }]]),
    );
  });

  it("counts the seller's paid SUCCEEDED purchases across their products only", async () => {
    const first = await seedProduct();
    const second = await prisma.digitalProduct.create({
      data: {
        expertProfileId: first.expertProfileId,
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
      expertProfileId: first.expertProfileId,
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
        expertProfileId: product.expertProfileId,
      }),
    );
    await expect(
      prisma.digitalProductPurchase.count({ where: { id: claim.id } }),
    ).resolves.toBe(0);
    await expect(reviewsOf(product.id)).resolves.toEqual([
      expect.objectContaining({ purchaseId: null, rating: 5 }),
    ]);
    const page = await readProductReviews(product.id);
    expect(page.reviewCount).toBe(1);
    expect(page.reviews.map((r) => r.authorName)).toEqual(["Deleted user"]);
  });
});

/** `count` reviews by distinct buyers, oldest last; each three in turn share one timestamp. */
async function seedManyReviews(productId: string, count: number) {
  const buyers = await Promise.all(
    Array.from({ length: count }, () => seedConsultee()),
  );
  for (const [i, buyer] of buyers.entries()) {
    await prisma.$executeRaw`
      INSERT INTO "DigitalProductReview"
        ("id", "productId", "buyerId", "rating", "body", "createdAt", "updatedAt")
      VALUES (${randomUUID()}, ${productId}, ${buyer.userId}, 4, ${`Review ${i}`},
        '2026-12-01 10:00:00.123+00'::timestamptz - make_interval(secs => ${Math.floor(i / 3)}),
        now())`;
  }
}

const liveOrder = async (productId: string) =>
  (
    await prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "DigitalProductReview"
      WHERE "productId" = ${productId} AND "removedAt" IS NULL
      ORDER BY "createdAt" DESC, "id" DESC`
  ).map((r) => r.id);

describe("every review stays in reach", () => {
  it("lists an open report on the 150th review on the staff page", async () => {
    const product = await seedProduct();
    await seedManyReviews(product.id, 150);
    const [oldest] = (await liveOrder(product.id)).slice(-1);
    await prisma.digitalProductReview.update({
      where: { id: oldest },
      data: {
        reportedAt: new Date(),
        reportReason: "Abusive about the seller",
      },
    });
    const detail = await readProductDetail(product.id);
    const listed = detail?.reviews.find((r) => r.id === oldest);
    expect(listed).toEqual(
      expect.objectContaining({
        reportReason: "Abusive about the seller",
        reportResolvedAt: null,
      }),
    );
    expect(detail?.reviews.length).toBeLessThanOrEqual(200);
    expect(new Set(detail?.reviews.map((r) => r.id)).size).toBe(
      detail?.reviews.length,
    );
  });

  it("pages the public list past 20 with no duplicate or gap across shared timestamps", async () => {
    const product = await seedProduct();
    await seedManyReviews(product.id, 47);
    const all = await liveOrder(product.id);
    await prisma.digitalProductReview.updateMany({
      // Removed rows sit after the first page, so its last row splits a shared timestamp.
      where: { id: { in: [all[25], all[30]] } },
      data: { removedAt: new Date(), removalReason: "Off topic" },
    });
    const expected = await liveOrder(product.id);

    const first = await readProductReviews(product.id);
    const seen = first.reviews.map((r) => r.id);
    expect(seen).toHaveLength(20);
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await readProductReviewsAfter(product.id, cursor);
      seen.push(...page.reviews.map((r) => r.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(expected);
    expect(seen).toHaveLength(45);
  });

  it("keeps paging when a page's reviews are removed between its scan and its read", async () => {
    const product = await seedProduct();
    await seedManyReviews(product.id, 47);
    const expected = await liveOrder(product.id);
    const first = await readProductReviews(product.id);

    const realQueryRaw = prisma.$queryRaw.bind(prisma);
    const queryRaw = vi.spyOn(prisma, "$queryRaw").mockImplementation((async (
      ...args: Parameters<typeof prisma.$queryRaw>
    ) => {
      const rows: unknown = await realQueryRaw(...args);
      // Staff remove the whole scanned page before its reviews are read.
      await prisma.digitalProductReview.updateMany({
        where: { id: { in: expected.slice(20, 40) } },
        data: { removedAt: new Date(), removalReason: "Spam link" },
      });
      return rows;
    }) as typeof prisma.$queryRaw);
    const emptied = await readProductReviewsAfter(
      product.id,
      first.nextCursor ?? "",
    ).finally(() => queryRaw.mockRestore());
    expect(emptied.reviews).toEqual([]);
    expect(emptied.nextCursor).not.toBeNull();

    const rest = await readProductReviewsAfter(
      product.id,
      emptied.nextCursor ?? "",
    );
    expect(rest.reviews.map((r) => r.id)).toEqual(expected.slice(40));
    expect(rest.nextCursor).toBeNull();
  });

  it("serves later pages without removed reviews, report or removal reasons, or seller state", async () => {
    const product = await seedProduct();
    await seedManyReviews(product.id, 23);
    const all = await liveOrder(product.id);
    await prisma.digitalProductReview.update({
      where: { id: all[21] },
      data: { removedAt: new Date(), removalReason: "Spam link" },
    });
    await prisma.digitalProductReview.update({
      where: { id: all[22] },
      data: {
        reportedAt: new Date(),
        reportReason: "Abusive about the seller",
      },
    });
    const { nextCursor } = await readProductReviews(product.id);
    const res = await getReviewsPage(
      new Request(
        `http://localhost/api/digital-products/${product.id}/reviews?cursor=${encodeURIComponent(nextCursor ?? "")}`,
      ),
      { params: Promise.resolve({ productId: product.id }) },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as {
      data: { reviews: Record<string, unknown>[]; nextCursor: string | null };
    };
    expect(body.data.reviews.map((r) => r.id)).toEqual([all[20], all[22]]);
    expect(body.data.nextCursor).toBeNull();
    for (const review of body.data.reviews) {
      expect(Object.keys(review).sort()).toEqual([
        "authorName",
        "body",
        "createdAt",
        "edited",
        "id",
        "rating",
        "reply",
      ]);
    }
    expect(text).not.toMatch(/Spam link|Abusive|buyerId|email/);

    // The product's own seller also gets the state their reply and report controls need.
    mockSessionUser = {
      id: product.hostUserId,
      expertProfileId: product.expertProfileId ?? "",
    };
    try {
      const own = await getReviewsPage(
        new Request(
          `http://localhost/api/digital-products/${product.id}/reviews?cursor=${encodeURIComponent(nextCursor ?? "")}`,
        ),
        { params: Promise.resolve({ productId: product.id }) },
      );
      const ownText = await own.text();
      expect(
        (JSON.parse(ownText) as { data: { reviews: unknown[] } }).data.reviews,
      ).toEqual([
        expect.objectContaining({
          id: all[20],
          seller: { reported: false, replyRemoved: false },
        }),
        expect.objectContaining({
          id: all[22],
          seller: { reported: true, replyRemoved: false },
        }),
      ]);
      expect(ownText).not.toMatch(/Spam link|Abusive/);
    } finally {
      mockSessionUser = null;
    }
  });
});

describe("the Library's reviews of products the buyer no longer holds", () => {
  it("lists a refunded author's review, off-sale and taken-down listings included, and lets them edit and delete it", async () => {
    const refunded = await seedProduct();
    const takenDown = await seedProduct();
    const held = await seedProduct();
    const buyer = await seedConsultee();
    for (const product of [refunded, takenDown, held]) {
      await seedPurchase(product.id, buyer.userId);
      await write(product.id, buyer.userId, 2, `About ${product.slug}`);
    }
    await prisma.digitalProductPurchase.updateMany({
      where: {
        buyerId: buyer.userId,
        productId: { in: [refunded.id, takenDown.id] },
      },
      data: { status: "REFUNDED" },
    });
    await prisma.digitalProduct.update({
      where: { id: takenDown.id },
      data: {
        status: "ARCHIVED",
        takenDownAt: new Date(),
        takedownReason: "Pirated",
      },
    });

    const lapsed = await readLapsedProductReviews(buyer.userId);
    expect(lapsed.map((r) => r.productId).sort()).toEqual(
      [refunded.id, takenDown.id].sort(),
    );
    expect(lapsed[0]).toEqual(
      expect.objectContaining({
        title: "Reviewed product",
        review: {
          rating: 2,
          body: expect.stringMatching(/^About /),
          removed: false,
        },
        canReview: true,
      }),
    );

    await expect(
      write(refunded.id, buyer.userId, 5, "Changed my mind"),
    ).resolves.toEqual(expect.objectContaining({ outcome: "edited" }));
    await expect(
      deleteOwnReview(prisma, refunded.id, buyer.userId),
    ).resolves.toBe("deleted");
    await expect(readLapsedProductReviews(buyer.userId)).resolves.toEqual([
      expect.objectContaining({ productId: takenDown.id }),
    ]);
  });

  it("is empty for a buyer whose every review is of a product they hold", async () => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    await seedPurchase(product.id, buyer.userId);
    await write(product.id, buyer.userId);
    await expect(readLapsedProductReviews(buyer.userId)).resolves.toEqual([]);
  });

  it("shows a staff-removed review only as removed", async () => {
    const product = await seedProduct();
    const buyer = await seedConsultee();
    await seedPurchase(product.id, buyer.userId, { status: "REFUNDED" });
    await prisma.$executeRaw`
      INSERT INTO "DigitalProductReview"
        ("id", "productId", "buyerId", "rating", "body", "removedAt", "removalReason", "createdAt", "updatedAt")
      VALUES (${randomUUID()}, ${product.id}, ${buyer.userId}, 1, 'Spam', now(), 'Spam link', now(), now())`;
    await expect(readLapsedProductReviews(buyer.userId)).resolves.toEqual([
      expect.objectContaining({
        review: { rating: 1, body: "Spam", removed: true },
        canReview: false,
      }),
    ]);
  });
});
