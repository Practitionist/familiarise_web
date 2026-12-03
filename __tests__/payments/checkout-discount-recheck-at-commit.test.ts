/**
 * @jest-environment node
 */

// The checkout commit spends a code's use only while the code is still the one
// pricing read: active, unexpired and worth the same on this order. An order
// already minted is resumed without reading the code again.

const tx = {
  user: {
    findUnique: jest.fn(async () => ({
      id: "buyer",
      consulteeProfile: { id: "ce-1", billingStateCode: null },
    })),
  },
  subscriptionPlan: { findUnique: jest.fn() },
  discountCode: { findUnique: jest.fn(), update: jest.fn() },
  payment: { findMany: jest.fn() },
  paymentLeg: { create: jest.fn() },
  referralCredit: { findMany: jest.fn() },
  referralCreditUsage: { aggregate: jest.fn() },
  platformFeeSchedule: { findFirst: jest.fn() },
  referralProgramConfig: { findUnique: jest.fn() },
  expertCustomerRelationship: { findUnique: jest.fn() },
  consultantFeeWaiver: { findFirst: jest.fn() },
  membership: { findFirst: jest.fn() },
};
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: (fn: (t: unknown) => unknown) => fn(tx) },
}));
jest.mock("../../lib/profiles/ensure-consultee-profile", () => ({
  ensureConsulteeProfile: jest.fn(async () => undefined),
}));
jest.mock("../../lib/payments/checkout/occupancy-validate", () => ({
  validateSlotAvailability: jest.fn(async () => undefined),
}));
const applyCredits: jest.Mock = jest.fn(async () => undefined);
jest.mock("../../lib/referrals/service", () => ({
  ...jest.requireActual("../../lib/referrals/service"),
  applyCreditsToPayment: (...args: unknown[]) => applyCredits(...args),
}));

import type { Tx } from "@/lib/prisma";
import { calculateAmountAndValidate } from "@/lib/payments/checkout/pricing";
import { settleCheckoutLegs } from "@/lib/payments/checkout/commit/payment-legs";
import type { CheckoutCommitInput } from "@/lib/payments/checkout/commit/types";
import {
  findReusablePendingOrderPayment,
  openOrderTargetOf,
} from "@/lib/payments/checkout/order-reuse";
import type { CheckoutInput } from "@/schemas/checkout";

const LIST_PAISE = 299_047;
const checkout: CheckoutInput = {
  appointmentType: "SUBSCRIPTION",
  planId: "plan-1",
  paymentGateway: "RAZORPAY",
  schedulingPeriodStartsAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  discountCode: "SAVE",
};

/** The stored code as pricing reads it: 10% off, no cap, no expiry, unlimited uses. */
const tenPercent = {
  id: "dc-1",
  isActive: true,
  expiresAt: null as Date | null,
  maxUses: null as number | null,
  currentUses: 0,
  discountType: "PERCENTAGE",
  discountValue: 10,
  maxDiscount: null as number | null,
  currency: "INR",
};
type StoredCode = typeof tenPercent;

/** The row every read of the code answers with; null once the code is deleted. */
let stored: StoredCode | null = tenPercent;

type Priced = Awaited<ReturnType<typeof calculateAmountAndValidate>>;

/** The commit's card leg, code use and credit re-read for an order priced as `priced`. */
const commit = (priced: Priced, request: CheckoutInput = checkout) =>
  settleCheckoutLegs(
    tx as unknown as Tx,
    {
      validatedData: request,
      userId: "buyer",
      mintedOrder: { id: "order_new", client_secret: null },
      isOrgSponsoredPayment: false,
      priced,
    } as unknown as CheckoutCommitInput,
    { payment: { id: "pay-new", amount: priced.amount, expiresAt: null } },
  );

/** Paise the priced order took off its list price for the code. */
const codeDiscountOf = (priced: Priced) =>
  priced.originalAmount +
  priced.taxAmount -
  priced.amount -
  priced.creditsApplied;

beforeEach(() => {
  stored = tenPercent;
  tx.discountCode.findUnique.mockImplementation(async () => stored);
  tx.subscriptionPlan.findUnique.mockResolvedValue({
    id: "plan-1",
    price: LIST_PAISE,
    priceCurrency: "INR",
    archivedAt: null,
    visibility: "PUBLIC",
    organizationId: null,
    status: "PUBLISHED",
    consultantProfile: {
      id: "cp-1",
      userId: "u-host",
      deletedAt: null,
      verificationStatus: "VERIFIED",
      acceptingRequests: true,
      user: { id: "u-host" },
    },
  });
  tx.payment.findMany.mockResolvedValue([]);
  tx.referralCredit.findMany.mockResolvedValue([]);
  tx.referralCreditUsage.aggregate.mockResolvedValue({
    _sum: { amount: null },
  });
  tx.platformFeeSchedule.findFirst.mockResolvedValue({
    id: "fs-1",
    marketplaceBps: 2000,
    ownLinkBps: 1000,
  });
  tx.referralProgramConfig.findUnique.mockResolvedValue(null);
  tx.expertCustomerRelationship.findUnique.mockResolvedValue(null);
  tx.consultantFeeWaiver.findFirst.mockResolvedValue(null);
  tx.membership.findFirst.mockResolvedValue(null);
});

describe("a code that changed between the pricing read and the commit", () => {
  it.each<[string, Partial<StoredCode>, Partial<StoredCode> | null]>([
    ["disabled", {}, { isActive: false }],
    ["past its expiry", {}, { expiresAt: new Date(Date.now() - 1_000) }],
    ["re-valued to 15%", {}, { discountValue: 15 }],
    ["given a lower cap", {}, { maxDiscount: 5_000 }],
    [
      "changed to a fixed amount",
      {},
      { discountType: "FIXED_AMOUNT", discountValue: 10_000 },
    ],
    [
      "moved to another currency",
      { discountType: "FIXED_AMOUNT", discountValue: 10_000 },
      { currency: "USD" },
    ],
    ["deleted", {}, null],
  ])(
    "is refused with 409 DISCOUNT_NOT_APPLICABLE when %s, and its use is not spent",
    async (_label, atPricing, change) => {
      stored = { ...tenPercent, ...atPricing };
      const priced = await calculateAmountAndValidate(checkout, "buyer");
      expect(priced.discountCodeId).toBe("dc-1");
      expect(codeDiscountOf(priced)).toBeGreaterThan(0);

      stored = change ? { ...stored, ...change } : null;

      await expect(commit(priced)).rejects.toMatchObject({
        httpStatus: 409,
        code: "DISCOUNT_NOT_APPLICABLE",
      });
      expect(tx.discountCode.update).not.toHaveBeenCalled();
      expect(applyCredits).not.toHaveBeenCalled();
    },
  );

  it("is still refused as exhausted when another buyer took its last use", async () => {
    stored = { ...tenPercent, maxUses: 1 };
    const priced = await calculateAmountAndValidate(checkout, "buyer");

    stored = { ...stored, currentUses: 1 };

    await expect(commit(priced)).rejects.toMatchObject({
      httpStatus: 409,
      code: "DISCOUNT_EXHAUSTED",
    });
    expect(tx.discountCode.update).not.toHaveBeenCalled();
  });
});

describe("a code that prices the order the same at the commit", () => {
  it.each<[string, Partial<StoredCode>, Partial<StoredCode>]>([
    ["an unchanged 10% code", {}, {}],
    [
      "an unchanged code the profitability floor caps",
      { discountValue: 100 },
      {},
    ],
    ["an unchanged code its own cap limits", { maxDiscount: 5_000 }, {}],
    [
      "an unchanged fixed-amount code",
      { discountType: "FIXED_AMOUNT", discountValue: 10_000 },
      {},
    ],
    [
      "a code whose expiry is still ahead",
      { expiresAt: new Date(Date.now() + 3_600_000) },
      {},
    ],
    [
      "a code another buyer used once meanwhile",
      { maxUses: 5 },
      { currentUses: 1 },
    ],
    [
      "a code re-valued above the same floor",
      { discountValue: 100 },
      { discountValue: 50 },
    ],
  ])(
    "commits %s and spends exactly one use",
    async (_label, atPricing, change) => {
      stored = { ...tenPercent, ...atPricing };
      const priced = await calculateAmountAndValidate(checkout, "buyer");
      const discount = codeDiscountOf(priced);
      expect(discount).toBeGreaterThan(0);
      expect(discount).toBeLessThan(LIST_PAISE);

      stored = { ...stored, ...change };

      await expect(commit(priced)).resolves.toEqual({
        actualCreditsApplied: 0,
        creditsRemainingAfter: null,
      });
      expect(tx.discountCode.update).toHaveBeenCalledTimes(1);
      expect(tx.discountCode.update).toHaveBeenCalledWith({
        where: { id: "dc-1" },
        data: { currentUses: { increment: 1 } },
      });
    },
  );

  it("commits an unchanged code on an order that also spends referral credit", async () => {
    const withCredits = { ...checkout, useReferralCredits: true };
    tx.referralCredit.findMany.mockResolvedValue([{ remainingAmount: 20_000 }]);
    const priced = await calculateAmountAndValidate(withCredits, "buyer");
    expect(priced.creditsApplied).toBeGreaterThan(0);
    expect(codeDiscountOf(priced)).toBe(29_905);

    await expect(commit(priced, withCredits)).resolves.toMatchObject({
      actualCreditsApplied: priced.creditsApplied,
    });
    expect(tx.discountCode.update).toHaveBeenCalledTimes(1);
    expect(applyCredits).toHaveBeenCalledTimes(1);
  });
});

it("resumes an order already minted with the code without reading the code again", async () => {
  const priced = await calculateAmountAndValidate(checkout, "buyer");
  const openedAt = new Date(Date.now() - 10 * 60_000);
  tx.payment.findMany.mockResolvedValue([
    {
      id: "pay-open",
      paymentIntent: "order_open",
      amount: priced.amount,
      currency: "INR",
      isMockPayment: false,
      expiresAt: new Date(Date.now() + 20 * 60_000),
      discountCodeId: "dc-1",
      appointment: {
        occurrences: [],
        subscription: {
          schedulingPeriodStartsAt: openedAt,
          schedulingPeriodEndsAt: new Date(openedAt.getTime() + 7 * 86_400_000),
          createdAt: openedAt,
          renewedFromSubscriptionId: null,
        },
        participants: [],
      },
    },
  ]);

  // The code is disabled after the order was minted.
  stored = { ...tenPercent, isActive: false };
  tx.discountCode.findUnique.mockClear();

  const { reusable, supersede } = await findReusablePendingOrderPayment(
    tx as unknown as Tx,
    {
      ...openOrderTargetOf(
        checkout,
        "buyer",
        null,
        priced.subscriptionSchedulingPeriod,
      )!,
      expectedAmountPaise: priced.amount,
      expectedDiscountCodeId: priced.discountCodeId,
    },
  );

  expect(reusable).toMatchObject({ id: "pay-open", amount: priced.amount });
  expect(supersede).toEqual([]);
  expect(tx.discountCode.findUnique).not.toHaveBeenCalled();
});
