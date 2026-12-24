/**
 * An expert's product sale on real Postgres: the capture stamps the source the
 * purchase was minted under on its Payment, the approved schedule's rate for that
 * source is the platform fee, and the first paid sale records the buyer's
 * relationship with the expert (first writer wins). A purchase with no stored
 * source settles as before, and a live fee waiver still zeroes the fee.
 *
 * Worked example: a ₹1,000 product (100,000 paise, no GST while unregistered) on
 * a schedule of 20 % marketplace and 10 % own link: ₹200 or ₹100 to the platform.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PaymentAttributionSource } from "@prisma/client";
import prisma from "../../lib/prisma";
import { handleDigitalProductPurchaseSuccess } from "../../lib/payments/webhooks/digital-product-purchase";
import { seedConsultee, seedHost } from "./booking/harness";

vi.mock("../../lib/digital-products/purchase-email", () => ({
  __esModule: true,
  prepareDigitalProductReceipt: vi.fn(async () => null),
  stageDigitalProductReceipt: vi.fn(async () => []),
  flushDigitalProductReceipt: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  __esModule: true,
  mintConsumerInvoiceBestEffort: vi.fn(async () => undefined),
}));

const PRICE = 100_000;

async function seedPendingSale(
  consultantProfileId: string,
  buyerId: string,
  attributionSource: PaymentAttributionSource | null,
) {
  const product = await prisma.digitalProduct.create({
    data: {
      expertProfileId: consultantProfileId,
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: BigInt(PRICE),
      status: "PUBLISHED",
      publishedAt: new Date(),
    },
    select: { id: true },
  });
  await prisma.digitalProductAsset.create({
    data: {
      productId: product.id,
      storageKey: `products/${product.id}/${randomUUID()}.pdf`,
      originalName: "Guide.pdf",
      mimeType: "application/pdf",
      sizeBytes: BigInt(1024),
      status: "VERIFIED",
      verifiedAt: new Date(),
    },
  });
  const orderId = `order_${randomUUID()}`;
  await prisma.digitalProductPurchase.create({
    data: {
      productId: product.id,
      buyerId,
      gatewayOrderId: orderId,
      amountPaise: BigInt(PRICE),
      status: "PENDING",
      attributionSource,
    },
  });
  return { productId: product.id, orderId };
}

/** Captures the order as the webhook would, then reads what the sale wrote. */
async function capture(
  sale: { productId: string; orderId: string },
  buyerId: string,
) {
  await handleDigitalProductPurchaseSuccess(
    sale.orderId,
    `pay_${randomUUID()}`,
    {
      type: "digital_product_purchase",
      productId: sale.productId,
      userId: buyerId,
      originalAmountPaise: String(PRICE),
      taxAmountPaise: "0",
      buyerCountry: "IN",
      gstRegime: "UNREGISTERED",
    },
    PRICE,
    "upi",
  );
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { paymentIntent: sale.orderId },
    select: {
      id: true,
      paymentStatus: true,
      attributionSource: true,
      attributionReferralId: true,
      platformFeeBps: true,
    },
  });
  const earning = await prisma.expertEarnings.findFirstOrThrow({
    where: { paymentId: payment.id },
    select: { platformFeePaise: true, expertSharePaise: true },
  });
  return { payment, earning };
}

function relationshipOf(consultantProfileId: string, buyerUserId: string) {
  return prisma.expertCustomerRelationship.findMany({
    where: { expertProfileId: consultantProfileId, buyerUserId },
    select: { source: true, firstPaymentId: true },
  });
}

describe("an expert's product sale and its fee source", () => {
  let scheduleId: string;

  beforeAll(async () => {
    const schedule = await prisma.platformFeeSchedule.create({
      data: {
        marketplaceBps: 2000,
        ownLinkBps: 1000,
        effectiveFrom: new Date(Date.now() - 60_000),
        makerUserId: randomUUID(),
        checkerUserId: randomUUID(),
        approvedAt: new Date(),
      },
      select: { id: true },
    });
    scheduleId = schedule.id;
  });
  afterAll(async () => {
    await prisma.platformFeeSchedule.delete({ where: { id: scheduleId } });
  });

  it("charges an own-link sale the own-link rate and records the relationship once; a later sale keeps the first", async () => {
    const host = await seedHost();
    const { userId: buyerId } = await seedConsultee();

    const first = await capture(
      await seedPendingSale(host.expertProfileId, buyerId, "OWN_LINK"),
      buyerId,
    );
    expect(first.payment).toMatchObject({
      paymentStatus: "SUCCEEDED",
      attributionSource: "OWN_LINK",
      attributionReferralId: null,
      platformFeeBps: 1000,
    });
    expect(first.earning).toMatchObject({
      platformFeePaise: 10_000,
      expertSharePaise: 90_000,
    });
    await expect(
      relationshipOf(host.expertProfileId, buyerId),
    ).resolves.toEqual([
      { source: "OWN_LINK", firstPaymentId: first.payment.id },
    ]);

    const second = await capture(
      await seedPendingSale(host.expertProfileId, buyerId, "MARKETPLACE"),
      buyerId,
    );
    expect(second.payment).toMatchObject({
      attributionSource: "MARKETPLACE",
      platformFeeBps: 2000,
    });
    expect(second.earning.platformFeePaise).toBe(20_000);
    await expect(
      relationshipOf(host.expertProfileId, buyerId),
    ).resolves.toEqual([
      { source: "OWN_LINK", firstPaymentId: first.payment.id },
    ]);
  }, 30_000);

  it("settles a purchase with no stored source as before: the buyer's relationship, else the marketplace rate", async () => {
    const host = await seedHost();
    const { userId: newBuyer } = await seedConsultee();
    const fresh = await capture(
      await seedPendingSale(host.expertProfileId, newBuyer, null),
      newBuyer,
    );
    expect(fresh.payment).toMatchObject({
      attributionSource: "MARKETPLACE",
      platformFeeBps: 2000,
    });
    expect(fresh.earning.platformFeePaise).toBe(20_000);
    await expect(
      relationshipOf(host.expertProfileId, newBuyer),
    ).resolves.toEqual([
      { source: "MARKETPLACE", firstPaymentId: fresh.payment.id },
    ]);

    const { userId: ownLinkBuyer } = await seedConsultee();
    await capture(
      await seedPendingSale(host.expertProfileId, ownLinkBuyer, "OWN_LINK"),
      ownLinkBuyer,
    );
    const legacy = await capture(
      await seedPendingSale(host.expertProfileId, ownLinkBuyer, null),
      ownLinkBuyer,
    );
    expect(legacy.payment).toMatchObject({
      attributionSource: "OWN_LINK",
      platformFeeBps: 1000,
    });
    expect(legacy.earning.platformFeePaise).toBe(10_000);
  }, 30_000);

  it("under a live fee waiver charges no fee but still stamps the source and records the relationship", async () => {
    const host = await seedHost();
    const { userId: buyerId } = await seedConsultee();
    const waiver = await prisma.expertFeeWaiver.create({
      data: {
        expertProfileId: host.expertProfileId,
        reason: "FOUNDING_EXPERT",
        sessionsRemaining: 1,
        expiresAt: new Date(Date.now() + 30 * 24 * 3600_000),
      },
      select: { id: true },
    });

    const sale = await capture(
      await seedPendingSale(host.expertProfileId, buyerId, "OWN_LINK"),
      buyerId,
    );
    expect(sale.payment).toMatchObject({
      attributionSource: "OWN_LINK",
      platformFeeBps: 0,
    });
    expect(sale.earning).toMatchObject({
      platformFeePaise: 0,
      expertSharePaise: PRICE,
    });
    await expect(
      prisma.expertFeeWaiver.findUniqueOrThrow({
        where: { id: waiver.id },
        select: { sessionsRemaining: true },
      }),
    ).resolves.toEqual({ sessionsRemaining: 0 });
    await expect(
      relationshipOf(host.expertProfileId, buyerId),
    ).resolves.toEqual([
      { source: "OWN_LINK", firstPaymentId: sale.payment.id },
    ]);
  }, 30_000);
});
