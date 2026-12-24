/**
 * The three product review bells on real Postgres: a new review rings its
 * seller inside the review's own transaction (never on an edit or a lost create
 * race), the first reply rings the review's author, and the reminder sweep
 * rings each opened, unreviewed purchase once.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => false,
  getNovuClient: () => {
    throw new Error("Novu is never called on the database tier");
  },
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
let mockFailAfterStage = vi.hoisted(() => false);
vi.mock("../../lib/novu/stage-bell", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/novu/stage-bell")
  >("../../lib/novu/stage-bell");
  return {
    ...actual,
    stageBell: async (...args: Parameters<typeof actual.stageBell>) => {
      const row = await actual.stageBell(...args);
      if (mockFailAfterStage) throw new Error("the caller's transaction fails");
      return row;
    },
  };
});

import prisma from "../../lib/prisma";
import { NOVU_WORKFLOWS } from "../../lib/novu/workflows";
import {
  clearReviewReply,
  replyToReview,
  writeOwnReview,
} from "../../lib/digital-products/reviews";
import { remindProductReviews } from "../../lib/digital-products/review-reminders";
import { getDigitalProductForViewer } from "../../lib/data/digital-products-public";
import { readProductReview } from "../../lib/data/digital-product-reviews";
import { GET as getReviewsPage } from "../../app/api/digital-products/[productId]/reviews/route";
import { seedConsultee, seedHost } from "./booking/harness";
import { learnerSeat, seedUser } from "./seed";

vi.mock("server-only", () => ({}));
// React 18.3's server `cache` exists only in the RSC build; outside it, a call runs as written.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
let mockSessionUser: { id: string; expertProfileId: string | null } | null =
  vi.hoisted(() => null);
vi.mock("../../lib/auth-server", () => ({
  getOptionalSession: async () =>
    mockSessionUser ? { user: mockSessionUser } : null,
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const reviewUrl = (slug: string, reviewId: string) =>
  `/explore/products/${slug}?review=${reviewId}#review-${reviewId}`;
const W = NOVU_WORKFLOWS;

async function seedOrg() {
  return prisma.organization.create({
    data: { name: "Review tier org", slug: `db-review-org-${randomUUID()}` },
    select: { id: true },
  });
}

async function seedProduct(
  owner: { expertProfileId: string } | { organizationId: string },
  data: { takenDownAt?: Date; status?: "PUBLISHED" | "ARCHIVED" } = {},
) {
  return prisma.digitalProduct.create({
    data: {
      ...owner,
      title: "Calm mornings",
      slug: `db-review-notice-${randomUUID()}`,
      description: "A product buyers review.",
      category: "DOCUMENT",
      pricePaise: BigInt(50_000),
      status: "PUBLISHED",
      ...data,
    },
    select: { id: true, slug: true },
  });
}

function seedPurchase(
  productId: string,
  buyerId: string,
  data: {
    status?: "SUCCEEDED" | "REFUNDED";
    openedDaysAgo?: number;
    remindedAt?: Date;
  } = {},
) {
  return prisma.digitalProductPurchase.create({
    data: {
      productId,
      buyerId,
      amountPaise: BigInt(50_000),
      gatewayOrderId: `order_${randomUUID()}`,
      status: data.status ?? "SUCCEEDED",
      firstDownloadedAt: new Date(
        Date.now() - (data.openedDaysAgo ?? 0) * DAY_MS,
      ),
      reviewReminderSentAt: data.remindedAt ?? null,
    },
    select: { id: true },
  });
}

const bellsTo = (workflowId: string, userId: string) =>
  prisma.notificationOutbox.findMany({
    where: { workflowId, recipients: { has: userId } },
    select: { recipients: true, payload: true },
  });

async function consultantProductWithBuyer() {
  const host = await seedHost();
  const product = await seedProduct({
    expertProfileId: host.expertProfileId,
  });
  const buyer = await seedConsultee();
  await seedPurchase(product.id, buyer.userId);
  return { host, product, buyer };
}

beforeEach(() => {
  mockFailAfterStage = false;
});

describe("a new review rings its seller", () => {
  it("stages one bell to the consultant, in the review's transaction", async () => {
    const { host, product, buyer } = await consultantProductWithBuyer();
    await prisma.user.update({
      where: { id: buyer.userId },
      data: { name: "Priya Sharma" },
    });
    const written = await writeOwnReview({
      productId: product.id,
      buyerId: buyer.userId,
      rating: 4,
      body: "Clear and short",
    });
    expect(written).toMatchObject({ outcome: "created" });
    const bells = await bellsTo(W.PRODUCT_REVIEW_RECEIVED, host.userId);
    // Ids, the title and the link only: no rating, text or name outlives a removal or an erasure.
    expect(bells).toEqual([
      {
        recipients: [host.userId],
        payload: {
          scope: "personal",
          organizationId: null,
          reviewId: (written as { reviewId: string }).reviewId,
          productTitle: "Calm mornings",
          productUrl: reviewUrl(
            product.slug,
            (written as { reviewId: string }).reviewId,
          ),
        },
      },
    ]);
  });

  it("stages nothing when the review's transaction rolls back", async () => {
    const { host, product, buyer } = await consultantProductWithBuyer();
    mockFailAfterStage = true;
    await expect(
      writeOwnReview({
        productId: product.id,
        buyerId: buyer.userId,
        rating: 5,
        body: null,
      }),
    ).rejects.toThrow("the caller's transaction fails");
    await expect(
      prisma.digitalProductReview.count({ where: { productId: product.id } }),
    ).resolves.toBe(0);
    await expect(
      bellsTo(W.PRODUCT_REVIEW_RECEIVED, host.userId),
    ).resolves.toEqual([]);
  });

  it("stages none for an edit, and one for two concurrent creates", async () => {
    const { host, product, buyer } = await consultantProductWithBuyer();
    const write = (rating: number) =>
      writeOwnReview({
        productId: product.id,
        buyerId: buyer.userId,
        rating,
        body: null,
      });
    const raced = await Promise.all([write(3), write(5)]);
    expect(raced.map((r) => r.outcome).sort()).toEqual(["created", "edited"]);
    await expect(write(1)).resolves.toMatchObject({ outcome: "edited" });
    await expect(
      bellsTo(W.PRODUCT_REVIEW_RECEIVED, host.userId),
    ).resolves.toHaveLength(1);
  });

  it("rings an organisation's active catalogue managers on its product", async () => {
    const org = await seedOrg();
    const member = async (
      role: "OWNER" | "MANAGER" | "MEMBER",
      status: "ACTIVE" | "SUSPENDED" = "ACTIVE",
    ) => {
      const { userId } = await seedUser("USER", "learner");
      const seat = role === "MEMBER" ? await learnerSeat(userId) : {};
      await prisma.orgMembership.create({
        data: { userId, organizationId: org.id, role, status, ...seat },
      });
      return userId;
    };
    const owner = await member("OWNER");
    const manager = await member("MANAGER");
    const learner = await member("MEMBER");
    const suspended = await member("MANAGER", "SUSPENDED");
    const product = await seedProduct({ organizationId: org.id });
    const buyer = await seedConsultee();
    await seedPurchase(product.id, buyer.userId);

    await writeOwnReview({
      productId: product.id,
      buyerId: buyer.userId,
      rating: 2,
      body: null,
    });
    const rows = await prisma.notificationOutbox.findMany({
      where: {
        workflowId: W.PRODUCT_REVIEW_RECEIVED,
        payload: { path: ["organizationId"], equals: org.id },
      },
      select: { recipients: true, payload: true },
    });
    expect(rows).toHaveLength(1);
    expect([...rows[0].recipients].sort()).toEqual([owner, manager].sort());
    expect(rows[0].recipients).not.toContain(learner);
    expect(rows[0].recipients).not.toContain(suspended);
    const [review] = await prisma.digitalProductReview.findMany({
      where: { productId: product.id },
      select: { id: true },
    });
    expect(rows[0].payload).toEqual({
      scope: "org",
      organizationId: org.id,
      reviewId: review.id,
      productTitle: "Calm mornings",
      productUrl: reviewUrl(product.slug, review.id),
    });
  });
});

describe("the seller's first reply rings the review's author", () => {
  async function reviewed() {
    const { product, buyer } = await consultantProductWithBuyer();
    const written = await writeOwnReview({
      productId: product.id,
      buyerId: buyer.userId,
      rating: 3,
      body: "Too short",
    });
    if (written.outcome !== "created") throw new Error("no review");
    return { product, buyer, reviewId: written.reviewId };
  }

  it("stages one bell for the first reply and none for a replacement or a rewrite", async () => {
    const { product, buyer, reviewId } = await reviewed();
    const target = { productId: product.id, reviewId };
    await expect(
      replyToReview({ ...target, body: "Thanks, a longer edition is coming" }),
    ).resolves.toMatchObject({ result: "done", bell: expect.anything() });
    await expect(
      replyToReview({ ...target, body: "Edited reply" }),
    ).resolves.toEqual({ result: "done", bell: null });
    await clearReviewReply(prisma, target);
    await replyToReview({ ...target, body: "Written again" });

    const bells = await bellsTo(W.PRODUCT_REVIEW_REPLIED, buyer.userId);
    expect(bells).toEqual([
      {
        recipients: [buyer.userId],
        payload: {
          scope: "personal",
          organizationId: null,
          reviewId,
          productTitle: "Calm mornings",
          productUrl: `/explore/products/${product.slug}`,
        },
      },
    ]);
  });

  it("stages none for an erased author, and the reply is still written", async () => {
    const { product, buyer, reviewId } = await reviewed();
    await prisma.user.update({
      where: { id: buyer.userId },
      data: { erasedAt: new Date() },
    });
    await expect(
      replyToReview({ productId: product.id, reviewId, body: "Thanks" }),
    ).resolves.toEqual({ result: "done", bell: null });
    await expect(
      bellsTo(W.PRODUCT_REVIEW_REPLIED, buyer.userId),
    ).resolves.toEqual([]);
  });
});

describe("the review reminder", () => {
  async function eligible(
    data: Parameters<typeof seedPurchase>[2] = {},
    product?: { id: string; slug: string },
  ) {
    const host = await seedHost();
    const target =
      product ?? (await seedProduct({ expertProfileId: host.expertProfileId }));
    const buyer = await seedConsultee();
    const purchase = await seedPurchase(target.id, buyer.userId, {
      openedDaysAgo: 6,
      ...data,
    });
    return { product: target, buyer, purchase };
  }

  const remindedAt = (purchaseId: string) =>
    prisma.digitalProductPurchase
      .findUniqueOrThrow({
        where: { id: purchaseId },
        select: { reviewReminderSentAt: true },
      })
      .then((row) => row.reviewReminderSentAt);

  it("rings a buyer who opened the product 5 to 30 days ago and has not rated it", async () => {
    const { product, buyer, purchase } = await eligible();
    await remindProductReviews();
    expect(await remindedAt(purchase.id)).not.toBeNull();
    const bells = await bellsTo(W.PRODUCT_REVIEW_REMINDER, buyer.userId);
    expect(bells).toEqual([
      {
        recipients: [buyer.userId],
        payload: {
          scope: "personal",
          organizationId: null,
          purchaseId: purchase.id,
          productTitle: "Calm mornings",
          libraryUrl: expect.stringMatching(
            new RegExp(`^/dashboard|^/explore/products/${product.slug}$`),
          ),
        },
      },
    ]);
  });

  it.each([
    ["opened under 5 days ago", { openedDaysAgo: 4 }],
    ["opened over 31 days ago", { openedDaysAgo: 32 }],
    ["already reminded", { remindedAt: new Date(Date.now() - DAY_MS) }],
    ["refunded", { status: "REFUNDED" as const }],
  ])("skips a purchase %s", async (_case, data) => {
    const { buyer, purchase } = await eligible(data);
    const before = await remindedAt(purchase.id);
    await remindProductReviews();
    expect(await remindedAt(purchase.id)).toEqual(before);
    await expect(
      bellsTo(W.PRODUCT_REVIEW_REMINDER, buyer.userId),
    ).resolves.toEqual([]);
  });

  it("skips a buyer who already reviewed the product", async () => {
    const { product, buyer, purchase } = await eligible();
    await prisma.digitalProductReview.create({
      data: { productId: product.id, buyerId: buyer.userId, rating: 5 },
    });
    await remindProductReviews();
    expect(await remindedAt(purchase.id)).toBeNull();
    await expect(
      bellsTo(W.PRODUCT_REVIEW_REMINDER, buyer.userId),
    ).resolves.toEqual([]);
  });

  it("skips a taken-down product and an erased buyer", async () => {
    const host = await seedHost();
    const takenDown = await seedProduct(
      { expertProfileId: host.expertProfileId },
      { takenDownAt: new Date() },
    );
    const down = await eligible({}, takenDown);
    const erased = await eligible();
    await prisma.user.update({
      where: { id: erased.buyer.userId },
      data: { erasedAt: new Date() },
    });
    await remindProductReviews();
    for (const { buyer, purchase } of [down, erased]) {
      expect(await remindedAt(purchase.id)).toBeNull();
      await expect(
        bellsTo(W.PRODUCT_REVIEW_REMINDER, buyer.userId),
      ).resolves.toEqual([]);
    }
  });

  it("counts a purchase that passed 30 days unreminded once, as skipped, and rings nothing", async () => {
    const { buyer, purchase } = await eligible({ openedDaysAgo: 30.5 });
    const reviewed = await eligible({ openedDaysAgo: 30.5 });
    await prisma.digitalProductReview.create({
      data: {
        productId: reviewed.product.id,
        buyerId: reviewed.buyer.userId,
        rating: 4,
      },
    });
    const first = await remindProductReviews();
    expect(first.expired).toBeGreaterThanOrEqual(1);
    expect(await remindedAt(purchase.id)).not.toBeNull();
    expect(await remindedAt(reviewed.purchase.id)).toBeNull();
    const stamp = await remindedAt(purchase.id);
    await remindProductReviews();
    expect(await remindedAt(purchase.id)).toEqual(stamp);
    await expect(
      bellsTo(W.PRODUCT_REVIEW_REMINDER, buyer.userId),
    ).resolves.toEqual([]);
  });

  it("skips the oldest expired purchase first and says when the expiry pass filled its cap", async () => {
    // A clock far ahead keeps every other suite's rows out of this run's look-back;
    // only this case seeds opens after today, so earlier runs' rows are settled first.
    await prisma.digitalProductPurchase.updateMany({
      where: {
        firstDownloadedAt: { gt: new Date() },
        reviewReminderSentAt: null,
      },
      data: { reviewReminderSentAt: new Date() },
    });
    const now = new Date(Date.now() + 400 * DAY_MS);
    const host = await seedHost();
    const product = await seedProduct({
      expertProfileId: host.expertProfileId,
    });
    const openedAt = async (daysBeforeNow: number) => {
      const buyer = await seedConsultee();
      return prisma.digitalProductPurchase.create({
        data: {
          productId: product.id,
          buyerId: buyer.userId,
          amountPaise: BigInt(50_000),
          gatewayOrderId: `order_${randomUUID()}`,
          status: "SUCCEEDED",
          firstDownloadedAt: new Date(now.getTime() - daysBeforeNow * DAY_MS),
        },
        select: { id: true },
      });
    };
    const newer = await openedAt(30.2);
    const older = await openedAt(30.8);
    const first = await remindProductReviews({ limit: 1, now });
    expect(first).toMatchObject({ expired: 1, expiredHasMore: true });
    expect(await remindedAt(older.id)).not.toBeNull();
    expect(await remindedAt(newer.id)).toBeNull();
    const second = await remindProductReviews({ limit: 1, now });
    expect(second).toMatchObject({ expired: 1, expiredHasMore: true });
    expect(await remindedAt(newer.id)).not.toBeNull();
    await expect(
      remindProductReviews({ limit: 1, now }),
    ).resolves.toMatchObject({ expired: 0, expiredHasMore: false });
  });

  it("rings once across two overlapping runs and a run the next day", async () => {
    const { buyer } = await eligible();
    await Promise.all([remindProductReviews(), remindProductReviews()]);
    await remindProductReviews({ now: new Date(Date.now() + DAY_MS) });
    await expect(
      bellsTo(W.PRODUCT_REVIEW_REMINDER, buyer.userId),
    ).resolves.toHaveLength(1);
  });
});

describe("the seller reaches a review of an archived product from its bell", () => {
  const archive = (productId: string) =>
    prisma.digitalProduct.update({
      where: { id: productId },
      data: { status: "ARCHIVED", archivedAt: new Date() },
    });

  it("links the bell to the review on a page the expert can open, and no one else can", async () => {
    const { host, product, buyer } = await consultantProductWithBuyer();
    await archive(product.id);
    const written = await writeOwnReview({
      productId: product.id,
      buyerId: buyer.userId,
      rating: 3,
      body: null,
    });
    if (written.outcome !== "created") throw new Error("no review");
    const [bell] = await bellsTo(W.PRODUCT_REVIEW_RECEIVED, host.userId);
    expect(bell.payload).toMatchObject({
      productUrl: reviewUrl(product.slug, written.reviewId),
    });

    const stranger = await seedConsultee();
    await expect(
      getDigitalProductForViewer(product.slug, host.userId),
    ).resolves.toMatchObject({ id: product.id });
    await expect(
      getDigitalProductForViewer(product.slug, stranger.userId),
    ).resolves.toBeNull();
    await expect(
      getDigitalProductForViewer(product.slug, null),
    ).resolves.toBeNull();
    await expect(
      readProductReview(product.id, written.reviewId),
    ).resolves.toMatchObject({ id: written.reviewId, rating: 3 });
  });

  it("opens an organisation's archived product to its catalogue manager only", async () => {
    const org = await seedOrg();
    const manager = await seedUser("USER", "learner");
    const learner = await seedUser("USER", "learner");
    for (const [userId, role] of [
      [manager.userId, "MANAGER"],
      [learner.userId, "MEMBER"],
    ] as const) {
      const seat = role === "MEMBER" ? await learnerSeat(userId) : {};
      await prisma.orgMembership.create({
        data: { userId, organizationId: org.id, role, ...seat },
      });
    }
    const product = await seedProduct(
      { organizationId: org.id },
      { status: "ARCHIVED" },
    );
    await expect(
      getDigitalProductForViewer(product.slug, manager.userId),
    ).resolves.toMatchObject({ id: product.id });
    await expect(
      getDigitalProductForViewer(product.slug, learner.userId),
    ).resolves.toBeNull();
  });

  it("keeps a taken-down product closed to its seller", async () => {
    const host = await seedHost();
    const product = await seedProduct(
      { expertProfileId: host.expertProfileId },
      { status: "ARCHIVED", takenDownAt: new Date() },
    );
    await expect(
      getDigitalProductForViewer(product.slug, host.userId),
    ).resolves.toBeNull();
  });

  it("serves later review pages to the seller of an archived product only", async () => {
    const host = await seedHost();
    const product = await seedProduct(
      { expertProfileId: host.expertProfileId },
      { status: "ARCHIVED" },
    );
    const page = (user: typeof mockSessionUser) => {
      mockSessionUser = user;
      return getReviewsPage(
        new Request(
          `http://localhost/api/digital-products/${product.id}/reviews?cursor=${encodeURIComponent(`${Date.now()}~${randomUUID()}`)}`,
        ),
        { params: Promise.resolve({ productId: product.id }) },
      );
    };
    const stranger = await seedConsultee();
    try {
      expect(
        (
          await page({
            id: host.userId,
            expertProfileId: host.expertProfileId,
          })
        ).status,
      ).toBe(200);
      expect(
        (await page({ id: stranger.userId, expertProfileId: null })).status,
      ).toBe(404);
      expect((await page(null)).status).toBe(404);
    } finally {
      mockSessionUser = null;
    }
  });

  it("reads one live review of the product, never a removed or another product's", async () => {
    const first = await consultantProductWithBuyer();
    const other = await consultantProductWithBuyer();
    const write = (p: { id: string }, buyerId: string) =>
      writeOwnReview({ productId: p.id, buyerId, rating: 4, body: "Fine" });
    const mine = await write(first.product, first.buyer.userId);
    const theirs = await write(other.product, other.buyer.userId);
    if (mine.outcome !== "created" || theirs.outcome !== "created") {
      throw new Error("no review");
    }
    await expect(
      readProductReview(first.product.id, theirs.reviewId),
    ).resolves.toBeNull();
    await prisma.digitalProductReview.update({
      where: { id: mine.reviewId },
      data: { removedAt: new Date(), removalReason: "Off topic" },
    });
    await expect(
      readProductReview(first.product.id, mine.reviewId),
    ).resolves.toBeNull();
  });
});
