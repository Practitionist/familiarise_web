/**
 * @vitest-environment node
 */

// A reload or second tab prices as if the buyer's own open order for the same
// item were released: its referral credit counts as available and its use of a
// code does not exhaust the code. Another buyer's open order still does.

import { beforeEach, expect, it, vi } from "vitest";
const tx = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(async function () {
      return {
        id: "buyer",
        learnerProfile: { id: "ce-1", billingStateCode: null },
      };
    }),
  },
  mentorshipPlan: { findUnique: vi.fn() },
  learnerProfile: {
    findUnique: vi.fn(async function () {
      return {
        id: "ce-1",
      };
    }),
  },
  discountCode: { findUnique: vi.fn() },
  payment: { findMany: vi.fn() },
  referralCredit: { findMany: vi.fn() },
  referralCreditUsage: { aggregate: vi.fn() },
  platformFeeSchedule: { findFirst: vi.fn() },
  referralProgramConfig: { findUnique: vi.fn() },
  expertCustomerRelationship: { findUnique: vi.fn() },
  expertFeeWaiver: { findFirst: vi.fn() },
  orgMembership: { findFirst: vi.fn() },
}));
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/checkout-open-order-edges")
    >("../fixtures/checkout-open-order-edges")
  ).prismaOnTx(() => tx),
);

import "../fixtures/checkout-open-order-edges";
import { calculateAmountAndValidate } from "@/lib/payments/checkout/pricing";
import {
  findReusablePendingOrderPayment,
  openOrderTargetOf,
} from "@/lib/payments/checkout/order-reuse";
import type { CheckoutInput } from "@/schemas/checkout";
import { purchaseTermsOf } from "@/lib/booking/entitlement";

// The page sends its load time as the start, which the server clamps to "now".
const input: CheckoutInput = {
  appointmentType: "MENTORSHIP",
  planId: "plan-1",
  paymentGateway: "RAZORPAY",
  schedulingPeriodStartsAt: new Date(Date.now() - 2 * 60_000).toISOString(),
};
const openedAt = new Date(Date.now() - 10 * 60_000);

/** The buyer's own unpaid order for this plan, as the reuse lookup reads it. */
const offering = {
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  durationInMonths: 1,
  durationInWeeks: null,
};
const openOrder = (amount: number, discountCodeId: string | null = null) => ({
  id: "pay-open",
  paymentIntent: "order_open",
  amountPaise: amount,
  currency: "INR",
  isMockPayment: false,
  expiresAt: new Date(Date.now() + 20 * 60_000),
  discountCodeId,
  appointment: {
    occurrences: [],
    // A "start now" order: its start is the instant it was created.
    mentorship: {
      id: "sub-open",
      schedulingPeriodStartsAt: openedAt,
      schedulingPeriodEndsAt: new Date(openedAt.getTime() + 7 * 86_400_000),
      createdAt: openedAt,
      renewedFromMentorshipId: null,
      // Frozen on the offering's own terms.
      schedulingTimezone: "Asia/Kolkata",
      ...purchaseTermsOf(offering, openedAt, "Asia/Kolkata"),
      mentorshipPlan: offering,
    },
    participants: [],
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  tx.mentorshipPlan.findUnique.mockResolvedValue({
    id: "plan-1",
    pricePaise: 299_047,
    priceCurrency: "INR",
    archivedAt: null,
    visibility: "PUBLIC",
    organizationId: null,
    status: "PUBLISHED",
    sessionsPerWeek: 1,
    durationInMonths: 1,
    expertProfile: {
      id: "cp-1",
      userId: "u-host",
      deletedAt: null,
      verificationStatus: "VERIFIED",
      isAcceptingRequests: true,
      user: { id: "u-host", timezone: "Asia/Kolkata" },
    },
  });
  tx.payment.findMany.mockResolvedValue([]);
  tx.referralCredit.findMany.mockResolvedValue([]);
  tx.referralCreditUsage.aggregate.mockResolvedValue({
    _sum: { amountPaise: null },
  });
  tx.platformFeeSchedule.findFirst.mockResolvedValue({
    id: "fs-1",
    marketplaceBps: 2000,
    ownLinkBps: 1000,
  });
  tx.referralProgramConfig.findUnique.mockResolvedValue(null);
  tx.expertCustomerRelationship.findUnique.mockResolvedValue(null);
  tx.expertFeeWaiver.findFirst.mockResolvedValue(null);
  tx.orgMembership.findFirst.mockResolvedValue(null);
});

it("prices a start-now reload with credits like the first tab, so the open order is reused", async () => {
  const withCredits = { ...input, useReferralCredits: true };
  tx.referralCredit.findMany.mockResolvedValue([
    { remainingAmountPaise: 20_000 },
  ]);
  const first = await calculateAmountAndValidate(withCredits, "buyer");
  expect(first.creditsApplied).toBe(20_000);

  // The first order now holds the ₹200; the balance reads 0.
  const held = openOrder(first.amount);
  tx.referralCredit.findMany.mockResolvedValue([]);
  tx.payment.findMany.mockResolvedValue([held]);
  tx.referralCreditUsage.aggregate.mockResolvedValue({
    _sum: { amountPaise: BigInt(20_000) },
  });
  const reload = await calculateAmountAndValidate(withCredits, "buyer");
  expect(reload.amount).toBe(first.amount);

  const { reusable, supersede } = await findReusablePendingOrderPayment(
    tx as never,
    {
      ...openOrderTargetOf(
        withCredits,
        "buyer",
        null,
        reload.mentorshipSchedulingPeriod,
      )!,
      expectedAmountPaise: reload.amount,
      expectedDiscountCodeId: reload.discountCodeId,
    },
  );
  expect(reusable?.id).toBe("pay-open");
  expect(supersede).toEqual([]);
});

it("counts and replaces a start-now order of the plan when a later start is chosen", async () => {
  const later = {
    ...input,
    useReferralCredits: true,
    schedulingPeriodStartsAt: new Date(
      Date.now() + 3 * 86_400_000,
    ).toISOString(),
  };
  tx.payment.findMany.mockResolvedValue([openOrder(279_047)]);
  tx.referralCreditUsage.aggregate.mockResolvedValue({
    _sum: { amountPaise: BigInt(20_000) },
  });
  const priced = await calculateAmountAndValidate(later, "buyer");
  // The replaced order gives its credit back, so this one may use it.
  expect(priced.creditsApplied).toBe(20_000);
  const { reusable, supersede } = await findReusablePendingOrderPayment(
    tx as never,
    {
      ...openOrderTargetOf(
        later,
        "buyer",
        null,
        priced.mentorshipSchedulingPeriod,
      )!,
      expectedAmountPaise: 279_047,
      expectedDiscountCodeId: null,
    },
  );
  expect(reusable).toBeNull();
  expect(supersede).toEqual([
    { id: expect.any(String), reason: "start-changed" },
  ]);
});

it("does not let the buyer's own open order exhaust a one-use code; another buyer's does", async () => {
  tx.discountCode.findUnique.mockResolvedValue({
    id: "dc-1",
    isActive: true,
    expiresAt: null,
    maxUses: 1,
    currentUses: 1,
    discountType: "PERCENTAGE",
    percentBps: 1000,
    amountPaise: null,
    maxDiscountPaise: null,
    currency: null,
  });
  const withCode = { ...input, discountCode: "once" };

  tx.payment.findMany.mockResolvedValue([openOrder(269_142, "dc-1")]);
  const own = await calculateAmountAndValidate(withCode, "buyer");
  expect(own.discountCodeId).toBe("dc-1");

  // The lookup is the buyer's own orders only, so another buyer's use finds nothing.
  tx.payment.findMany.mockResolvedValue([]);
  await expect(
    calculateAmountAndValidate(withCode, "second-buyer"),
  ).rejects.toMatchObject({ name: "DiscountExhaustedError" });
  expect(tx.payment.findMany).toHaveBeenLastCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ userId: "second-buyer" }),
    }),
  );
});
