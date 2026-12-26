/**
 * The product page's read on real Postgres: it answers only the expert who owns
 * the product, and Sales is what succeeded purchases paid less the money
 * refunded on them.
 */
import { randomUUID } from "node:crypto";
import type {
  DigitalProductAssetStatus,
  DigitalProductPurchaseStatus,
  RefundStatus,
} from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import prisma from "../../lib/prisma";
import { readOwnerProduct } from "../../lib/data/expert-products";
import { seedHost, seedLearner } from "./booking/harness";

const PRICE = 49_900;

const seedProduct = (owner: {
  expertProfileId?: string;
  organizationId?: string;
}) =>
  prisma.digitalProduct.create({
    data: {
      ...owner,
      title: "Kit",
      slug: `db-tier-${randomUUID()}`,
      description: "Text",
      category: "TEMPLATE",
      pricePaise: BigInt(PRICE),
      status: "PUBLISHED",
    },
    select: { id: true },
  });

const asset = (
  productId: string,
  originalName: string,
  status: DigitalProductAssetStatus,
  order = 0,
) =>
  prisma.digitalProductAsset.create({
    data: {
      productId,
      originalName,
      status,
      order,
      storageKey: `products/${randomUUID()}.pdf`,
      mimeType: "application/pdf",
      sizeBytes: BigInt(1024),
    },
  });

/** A purchase by a new buyer; one with money carries its payment and refunds. */
async function purchase(
  productId: string,
  status: DigitalProductPurchaseStatus,
  amount: number,
  refunds: [RefundStatus, number][] = [],
) {
  const { userId } = await seedLearner();
  const payment =
    amount === 0
      ? null
      : await prisma.payment.create({
          data: {
            amountPaise: BigInt(amount),
            originalAmountPaise: BigInt(amount),
            paymentMethod: "CARD",
            paymentIntent: `order_dbtier_${randomUUID()}`,
            paymentGateway: "RAZORPAY",
            paymentStatus: status === "PENDING" ? "PENDING" : "SUCCEEDED",
            userId,
            isMockPayment: true,
            legs: { create: [{ source: "CARD", amountPaise: BigInt(amount) }] },
          },
        });
  for (const [refundStatus, refunded] of refunds) {
    await prisma.refund.create({
      data: {
        paymentId: payment!.id,
        amountPaise: BigInt(refunded),
        status: refundStatus,
        refundId: `rfnd_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
  }
  return prisma.digitalProductPurchase.create({
    data: {
      productId,
      buyerId: userId,
      amountPaise: BigInt(amount),
      status,
      paymentId: payment?.id,
      // Only a free claim has no gateway order.
      gatewayOrderId: payment?.paymentIntent,
    },
  });
}

describe("readOwnerProduct", () => {
  it("answers only the owning expert", async () => {
    const host = await seedHost();
    const other = await seedHost();
    const org = await prisma.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    });
    const mine = await seedProduct({ expertProfileId: host.expertProfileId });
    const orgs = await seedProduct({ organizationId: org.id });
    const read = (id: string) => readOwnerProduct(id, host.expertProfileId);

    await expect(read(mine.id)).resolves.toMatchObject({ id: mine.id });
    await expect(
      readOwnerProduct(mine.id, other.expertProfileId),
    ).resolves.toBeNull();
    await expect(read(orgs.id)).resolves.toBeNull();
    await expect(read(randomUUID())).resolves.toBeNull();
    // Postgres refuses a malformed uuid, so null shows no query carried it.
    await expect(read("nope")).resolves.toBeNull();
  });

  it("counts succeeded sales less money refunded on them, and file downloads", async () => {
    const host = await seedHost();
    const { id } = await seedProduct({
      expertProfileId: host.expertProfileId,
    });
    const file = await asset(id, "guide.pdf", "VERIFIED");

    const whole = await purchase(id, "SUCCEEDED", PRICE);
    await purchase(id, "SUCCEEDED", PRICE, [["SUCCEEDED", 10_000]]);
    await purchase(id, "SUCCEEDED", PRICE, [
      ["PENDING", 7_000],
      ["FAILED", 8_000],
    ]);
    const free = await purchase(id, "SUCCEEDED", 0);
    const gone = await purchase(id, "REFUNDED", PRICE, [["SUCCEEDED", PRICE]]);
    await purchase(id, "PENDING", PRICE);

    await prisma.digitalProductDownload.createMany({
      data: [
        { purchaseId: whole.id, assetId: file.id },
        { purchaseId: whole.id, assetId: file.id },
        { purchaseId: free.id, assetId: file.id },
        { purchaseId: gone.id, assetId: file.id },
        { purchaseId: whole.id, assetId: file.id, isStreamed: true },
      ],
    });

    const view = await readOwnerProduct(id, host.expertProfileId);
    expect(view?.numbers).toEqual({
      buyers: 4,
      salesPaise: 3 * PRICE - 10_000,
      // A download stays counted after its purchase is refunded.
      downloads: 4,
    });
    expect(view?.pricePaise).toBe(PRICE);
  });

  it("reads zero when nothing was sold", async () => {
    const host = await seedHost();
    const { id } = await seedProduct({
      expertProfileId: host.expertProfileId,
    });
    const view = await readOwnerProduct(id, host.expertProfileId);
    expect(view?.numbers).toEqual({ buyers: 0, salesPaise: 0, downloads: 0 });
    expect(view?.files).toEqual([]);
    expect(view?.reviews).toMatchObject({ rating: null, reviewCount: 0 });
  });

  it("lists live files in order, then the newest rejected ones, with reviews", async () => {
    const host = await seedHost();
    const { id } = await seedProduct({
      expertProfileId: host.expertProfileId,
    });
    await asset(id, "second.pdf", "PENDING", 2);
    await asset(id, "first.pdf", "VERIFIED", 1);
    await asset(id, "replaced.pdf", "SUPERSEDED", 0);
    for (let i = 1; i <= 11; i++) {
      await asset(id, `bad-${i}.pdf`, "REJECTED", i);
    }
    const bought = await purchase(id, "SUCCEEDED", PRICE);
    await prisma.digitalProductReview.create({
      data: {
        productId: id,
        buyerId: bought.buyerId,
        purchaseId: bought.id,
        rating: 4,
        body: "Useful",
      },
    });

    const view = await readOwnerProduct(id, host.expertProfileId);
    expect(view?.files.map((f) => f.name)).toEqual([
      "first.pdf",
      "second.pdf",
      ...Array.from({ length: 10 }, (_, i) => `bad-${11 - i}.pdf`),
    ]);
    expect(view?.liveFileCount).toBe(2);
    expect(view?.reviews.reviewCount).toBe(1);
    expect(view?.reviews.reviews[0]).toMatchObject({ rating: 4 });
  });
});
