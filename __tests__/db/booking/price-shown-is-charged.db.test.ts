/**
 * What a page shows is what its button charges, on real Postgres: a product whose seller raised the price
 * after the page loaded is refused with the new price and opens no order, and a buyer who only names an
 * organisation for its reports keeps the welcome discount and the referral credit the page took off.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "./harness-request-doors";

vi.mock("../../../lib/payments/core/razorpay", () => ({
  createRazorpayOrder: vi.fn(async ({ amount }: { amount: number }) => ({
    id: `order_${globalThis.crypto.randomUUID()}`,
    amount,
    currency: "INR",
  })),
  cancelRazorpayOrder: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/payments/core/saved-card-customer", () => ({
  savedCardCustomerId: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).consentGrantedMock(),
);

import { calculatePricing } from "../../../app/checkout/plans/math";
import { POST as buyProduct } from "../../../app/api/digital-products/[productId]/purchase/route";
import { createRazorpayOrder } from "../../../lib/payments/core/razorpay";
import { handleCheckout } from "../../../lib/payments/checkout";
import { quoteDigitalProduct } from "../../../lib/payments/pricing/digital-product-price";
import { resolveCheckoutAttribution } from "../../../lib/referrals/attribution";
import { applyReferralCode } from "../../../lib/referrals/service";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { learnerSeat, seedUser } from "../seed";
import { futureAt, seedHost } from "./harness";
import { sessionUser } from "./harness-edges";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

runAsRegisteredPlatform();

describe("a product whose price was raised after the page loaded", () => {
  async function onThePage(pricePaise: number) {
    const { expertProfileId } = await seedHost();
    const { id } = await prisma.digitalProduct.create({
      data: {
        expertProfileId,
        title: "Database tier product",
        slug: `db-tier-${randomUUID()}`,
        description: "A product for the database tier.",
        category: "DOCUMENT",
        pricePaise: BigInt(pricePaise),
        status: "PUBLISHED",
        publishedAt: new Date(),
      },
    });
    await prisma.digitalProductAsset.create({
      data: {
        productId: id,
        storageKey: `products/${id}/${randomUUID()}.pdf`,
        originalName: "Guide.pdf",
        mimeType: "application/pdf",
        sizeBytes: BigInt(1024),
        status: "VERIFIED",
        verifiedAt: new Date(),
      },
    });
    const buyer = await seedBuyer();
    sessionUser.current = { id: buyer.userId, role: "USER" };
    const press = (shownTotalPaise: number) =>
      buyProduct(
        new NextRequest("http://localhost/x", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            refundWindowAcknowledged: true,
            shownTotalPaise,
          }),
        }),
        { params: Promise.resolve({ productId: id }) },
      );
    return { id, buyer, press, quote: await quoteDigitalProduct(pricePaise) };
  }

  it("is refused with the new price and opens no order; the new price then sells", async () => {
    const { id, buyer, press, quote } = await onThePage(50_000);
    expect(quote.totalPaise).toBe(59_000);
    await prisma.digitalProduct.update({
      where: { id },
      data: { pricePaise: BigInt(80_000) },
    });

    const minted = vi.mocked(createRazorpayOrder).mock.calls.length;
    const refused = await press(quote.totalPaise);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "PRICE_CHANGED",
      error: "The price is now ₹944.00. You have not been charged.",
    });
    expect(vi.mocked(createRazorpayOrder).mock.calls).toHaveLength(minted);
    expect(
      await prisma.digitalProductPurchase.count({
        where: { productId: id, buyerId: buyer.userId },
      }),
    ).toBe(0);

    const sold = await press(94_400);
    expect(sold.status).toBe(201);
    expect((await sold.json()).data.amount).toBe(94_400);
  });

  it("is refused when it is one paisa more than shown", async () => {
    const { press, quote } = await onThePage(50_000);
    expect((await press(quote.totalPaise - 1)).status).toBe(409);
  });

  it("sells at the lower price when it fell", async () => {
    const { id, press, quote } = await onThePage(50_000);
    await prisma.digitalProduct.update({
      where: { id },
      data: { pricePaise: BigInt(40_000) },
    });
    const sold = await press(quote.totalPaise);
    expect(sold.status).toBe(201);
    expect((await sold.json()).data.amount).toBe(47_200);
  });
});

describe("a referred buyer who pays with their own card", () => {
  const CREDIT = 20_000;
  beforeAll(async () => {
    const live = {
      isActive: true,
      isPaused: false,
      monthlyBudgetPaise: 1_000_000_000,
      currentMonthSpentPaise: 0,
      minOrderPaise: 50_000,
      // Half the 20 % fee, so the one cap leaves room for credit beside it.
      discountBps: 1_000,
      redemptionCapBps: 2_000,
    };
    await prisma.referralProgramConfig.upsert({
      where: { id: "singleton" },
      create: { id: "singleton", ...live },
      update: live,
    });
  });
  afterAll(async () => {
    await prisma.referralProgramConfig.deleteMany();
  });

  /** An organisation that only tags what its members buy; the member has no seat. */
  async function taggingOrg(userId: string) {
    const org = await prisma.organization.create({
      data: {
        name: "Tagging org",
        slug: `tagging-${randomUUID()}`,
        status: "ACTIVE",
      },
    });
    const account = await prisma.billingAccount.create({
      data: {
        ownerOrgId: org.id,
        billingEmail: `${randomUUID()}@db-tier.example.invalid`,
        fundingSource: "PERSONAL",
      },
    });
    await prisma.organization.update({
      where: { id: org.id },
      data: { billingAccountId: account.id },
    });
    await prisma.orgMembership.create({
      data: {
        userId,
        organizationId: org.id,
        role: "MEMBER",
        ...(await learnerSeat(userId)),
      },
    });
    return org.id;
  }

  it.each([
    ["no organisation", false],
    ["an organisation named for its reports", true],
  ])(
    "with %s is charged the page's total, welcome discount and credit included",
    async (_, tagged) => {
      const host = await seedHost();
      await publishEveryHour(host);
      const plan = await seedConsultationPlan(host, "Priced consultation");
      const buyer = await seedBuyer();
      const friend = await seedUser();
      const code = `DB${randomUUID().slice(0, 8)}`;
      await prisma.referralCode.create({
        data: { userId: friend.userId, code },
      });
      await applyReferralCode(buyer.userId, code);
      await prisma.referralCredit.create({
        data: {
          userId: buyer.userId,
          source: "REFERRAL_BONUS",
          state: "VESTED",
          vestedAt: new Date(),
          amountPaise: CREDIT,
          remainingAmountPaise: CREDIT,
          expiresAt: new Date(Date.now() + 90 * 86_400_000),
        },
      });
      const terms = await resolveCheckoutAttribution(prisma, {
        buyerUserId: buyer.userId,
        expertProfileId: host.expertProfileId,
        expertUserId: host.userId,
        viaToken: null,
        orgFunded: false,
        hasDiscountCode: false,
      });
      expect(terms.welcomeDiscount).not.toBeNull();
      const shown = calculatePricing(Number(plan.pricePaise), {
        creditsApplied: CREDIT,
        welcomeDiscount: terms.welcomeDiscount,
        creditCapBps: terms.creditCapBps,
        promoFeeBps: terms.promoFeeBps,
        gstRegistered: true,
      });
      expect(shown.discountAmount).toBeGreaterThan(0);
      expect(shown.creditsApplied).toBeGreaterThan(0);

      await handleCheckout(
        {
          ...consultationCheckout(plan.id, futureAt(5, 11), randomUUID()),
          useReferralCredits: true,
          shownTotalPaise: Math.round(shown.total),
          ...(tagged ? { organizationId: await taggingOrg(buyer.userId) } : {}),
        },
        buyer.userId,
      );
      const payment = await prisma.payment.findFirstOrThrow({
        where: { userId: buyer.userId },
        select: {
          amountPaise: true,
          welcomeDiscountPaise: true,
          organizationId: true,
        },
      });
      expect(Number(payment.amountPaise)).toBe(Math.round(shown.total));
      expect(Number(payment.welcomeDiscountPaise)).toBe(shown.discountAmount);
      expect(payment.organizationId !== null).toBe(tagged);
    },
  );
});
