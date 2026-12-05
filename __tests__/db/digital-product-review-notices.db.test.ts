/**
 * The three product review bells on real Postgres: a new review rings its
 * seller inside the review's own transaction (never on an edit or a lost create
 * race), the first reply rings the review's author, and the reminder sweep
 * rings each opened, unreviewed purchase once.
 */
import { randomUUID } from "node:crypto";

jest.mock("../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => false,
  getNovuClient: () => {
    throw new Error("Novu is never called on the database tier");
  },
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  ...jest.requireActual("../../lib/cron/with-cron-lock"),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
let mockFailAfterStage = false;
jest.mock("../../lib/novu/stage-bell", () => {
  const actual = jest.requireActual("../../lib/novu/stage-bell");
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
import { seedConsultee, seedHost } from "./booking/harness";
import { seedUser } from "./seed";

jest.mock("server-only", () => ({}));

const DAY_MS = 24 * 60 * 60 * 1000;
const W = NOVU_WORKFLOWS;

async function seedOrg() {
  return prisma.organization.create({
    data: { name: "Review tier org", slug: `db-review-org-${randomUUID()}` },
    select: { id: true },
  });
}

async function seedProduct(
  owner: { consultantProfileId: string } | { organizationId: string },
  data: { takenDownAt?: Date } = {},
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
    consultantProfileId: host.consultantProfileId,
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
          productUrl: `/explore/products/${product.slug}`,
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
      role: "OWNER" | "MANAGER" | "LEARNER",
      status: "ACTIVE" | "SUSPENDED" = "ACTIVE",
    ) => {
      const { userId } = await seedUser("CONSULTEE");
      await prisma.membership.create({
        data: { userId, organizationId: org.id, role, status },
      });
      return userId;
    };
    const owner = await member("OWNER");
    const manager = await member("MANAGER");
    const learner = await member("LEARNER");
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
    expect(rows[0].payload).toEqual({
      scope: "org",
      organizationId: org.id,
      reviewId: expect.any(String),
      productTitle: "Calm mornings",
      productUrl: `/explore/products/${product.slug}`,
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
      product ??
      (await seedProduct({ consultantProfileId: host.consultantProfileId }));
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
      { consultantProfileId: host.consultantProfileId },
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

  it("rings once across two overlapping runs and a run the next day", async () => {
    const { buyer } = await eligible();
    await Promise.all([remindProductReviews(), remindProductReviews()]);
    await remindProductReviews({ now: new Date(Date.now() + DAY_MS) });
    await expect(
      bellsTo(W.PRODUCT_REVIEW_REMINDER, buyer.userId),
    ).resolves.toHaveLength(1);
  });
});
