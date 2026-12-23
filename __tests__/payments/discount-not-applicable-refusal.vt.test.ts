/**
 * @vitest-environment node
 */

// A discount code on an order whose take cannot fund promo (a live fee waiver or a host-org
// seller) is refused in pricing with DISCOUNT_NOT_APPLICABLE, so commit never spends a use.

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
  discountCode: {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  platformFeeSchedule: { findFirst: vi.fn() },
  referralProgramConfig: { findUnique: vi.fn() },
  expertCustomerRelationship: { findUnique: vi.fn() },
  expertFeeWaiver: { findFirst: vi.fn() },
  orgMembership: { findFirst: vi.fn() },
}));
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/checkout-open-order-edges.vt")
    >("../fixtures/checkout-open-order-edges.vt")
  ).prismaOnTx(() => tx),
);
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

import "../fixtures/checkout-open-order-edges.vt";
import { calculateAmountAndValidate } from "@/lib/payments/checkout/pricing";
import { classifyError } from "@/lib/errors/classification/payment-error-classification";
import type { CheckoutInput } from "@/schemas/checkout";

const input: CheckoutInput = {
  appointmentType: "MENTORSHIP",
  planId: "plan-1",
  paymentGateway: "RAZORPAY",
  discountCode: "save10",
};

beforeEach(() => {
  vi.clearAllMocks();
  tx.mentorshipPlan.findUnique.mockResolvedValue({
    id: "plan-1",
    pricePaise: 100_000,
    priceCurrency: "INR",
    archivedAt: null,
    visibility: "PUBLIC",
    organizationId: null,
    status: "PUBLISHED",
    expertProfile: {
      id: "cp-1",
      userId: "u-host",
      deletedAt: null,
      verificationStatus: "VERIFIED",
      isAcceptingRequests: true,
      user: { id: "u-host" },
    },
  });
  tx.discountCode.findUnique.mockResolvedValue({
    id: "dc-1",
    isActive: true,
    expiresAt: null,
    maxUses: 100,
    currentUses: 3,
    discountType: "PERCENTAGE",
    percentBps: 1000,
    amountPaise: null,
    maxDiscountPaise: null,
    currency: null,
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

it.each([
  [
    "a live fee waiver",
    () => tx.expertFeeWaiver.findFirst.mockResolvedValue({ id: "w-1" }),
  ],
  [
    "a host-organisation seller",
    () => tx.orgMembership.findFirst.mockResolvedValue({ id: "m-1" }),
  ],
])(
  "refuses a code on %s with DISCOUNT_NOT_APPLICABLE (409) before commit",
  async (_, arrange) => {
    arrange();
    const error = await calculateAmountAndValidate(input, "buyer").catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "DISCOUNT_NOT_APPLICABLE",
      httpStatus: 409,
    });
    expect(classifyError(error)).toMatchObject({ httpStatus: 409 });
    expect(tx.discountCode.update).not.toHaveBeenCalled();
    expect(tx.discountCode.updateMany).not.toHaveBeenCalled();
  },
);

it("prices the same code on a marketplace order whose take funds promo", async () => {
  const priced = await calculateAmountAndValidate(input, "buyer");
  expect(priced.discountCodeId).toBe("dc-1");
  expect(priced.amount).toBeLessThan(priced.originalAmount + priced.taxAmount);
  expect(tx.discountCode.update).not.toHaveBeenCalled();
});

it("does not refuse a waived order that carries no code", async () => {
  tx.expertFeeWaiver.findFirst.mockResolvedValue({ id: "w-1" });
  const priced = await calculateAmountAndValidate(
    { ...input, discountCode: undefined },
    "buyer",
  );
  expect(priced.discountCodeId).toBeNull();
});
