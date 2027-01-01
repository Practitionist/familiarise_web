/**
 * @vitest-environment node
 */

// The checkout commit spends a code's use only while the code still gives the buyer the
// total the order was priced at. A code that is disabled, expired, deleted or worth a
// different amount is refused with the order's new total, and nothing is written. An
// order already minted is resumed without reading the code again.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/checkout-pricing-world")>(
      "../fixtures/checkout-pricing-world",
    )
  ).prismaOnPricingTx(),
);
vi.mock("../../lib/profiles/ensure-learner-profile", async () =>
  (
    await vi.importActual<typeof import("../fixtures/noop-module")>(
      "../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../lib/payments/checkout/occupancy-validate", async () =>
  (
    await vi.importActual<typeof import("../fixtures/noop-module")>(
      "../fixtures/noop-module",
    )
  ).noopModule(),
);
const applyCredits: Mock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/referrals/service", async () => ({
  ...(await vi.importActual<typeof import("../../lib/referrals/service")>(
    "../../lib/referrals/service",
  )),
  applyCreditsToPayment: (...args: unknown[]) => applyCredits(...args),
}));

import { purchaseTermsOf } from "@/lib/booking/entitlement";
import type { Tx } from "@/lib/prisma";
import { calculateAmountAndValidate } from "@/lib/payments/checkout/pricing";
import { settleCheckoutLegs } from "@/lib/payments/checkout/commit/payment-legs";
import type { CheckoutCommitInput } from "@/lib/payments/checkout/commit/types";
import {
  findReusablePendingOrderPayment,
  openOrderTargetOf,
} from "@/lib/payments/checkout/order-reuse";
import type { CheckoutInput } from "@/schemas/checkout";
import {
  arrangeMarketplaceMentorship,
  arrangeReferredFirstPurchase,
  pricingTx as tx,
} from "../fixtures/checkout-pricing-world";
import { freezeDateAt } from "../fixtures/frozen-date";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";

/** A ₹2,000 plan at a 20% fee on an unregistered platform: no GST on the order. */
const LIST_PAISE = 200_000;
/**
 * The most the platform funds on this order: the ₹400 fee less the ₹70.80 gateway estimate.
 * A 25% code asks for ₹500 and takes ₹329.20, so the buyer is quoted ₹1,670.80.
 */
const FLOOR_PAISE = 32_920;
const QUOTED_PAISE = LIST_PAISE - FLOOR_PAISE;

const checkout: CheckoutInput = {
  appointmentType: "MENTORSHIP",
  planId: "plan-1",
  paymentGateway: "RAZORPAY",
  schedulingPeriodStartsAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  discountCode: "SAVE",
};

/** The stored code as pricing reads it: 25% off, no cap, no expiry, unlimited uses. */
const quarterOff = {
  id: "dc-1",
  isActive: true,
  expiresAt: null as Date | null,
  maxUses: null as number | null,
  currentUses: 0,
  discountType: "PERCENTAGE",
  percentBps: 2500 as number | null,
  amountPaise: null as number | null,
  maxDiscountPaise: null as number | null,
  currency: "INR",
};
type StoredCode = typeof quarterOff;
const flat = (paise: number): Partial<StoredCode> => ({
  discountType: "FIXED_AMOUNT",
  percentBps: null,
  amountPaise: paise,
});

/** The row every read of the code answers with; null once the code is deleted. */
let stored: StoredCode | null = quarterOff;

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
    { payment: { id: "pay-new", amountPaise: priced.amount, expiresAt: null } },
  );

/** Prices the order with the code as `atPricing`, then stores `change` before the commit. */
async function pricedThenChanged(
  atPricing: Partial<StoredCode>,
  change: Partial<StoredCode> | null,
  request: CheckoutInput = checkout,
): Promise<Priced> {
  stored = { ...quarterOff, ...atPricing };
  const priced = await calculateAmountAndValidate(request, "buyer");
  expect(priced.discountCodeId).toBe("dc-1");
  stored = change ? { ...stored, ...change } : null;
  return priced;
}

/**
 * The commit of `priced` is refused with the price-changed 409 carrying `body`, writes nothing
 * for the code, and the total it carries is what a fresh checkout of `request` is then priced at.
 */
async function expectPriceChanged(
  priced: Priced,
  body: { newTotalPaise: number; discountRemoved: boolean },
  request: CheckoutInput = checkout,
) {
  await expect(commit(priced, request)).rejects.toMatchObject({
    httpStatus: 409,
    code: "DISCOUNT_PRICE_CHANGED",
    currency: "INR",
    totalUnchanged: body.newTotalPaise === priced.amount,
    ...body,
  });
  expect(tx.discountCode.update).not.toHaveBeenCalled();
  expect(applyCredits).not.toHaveBeenCalled();
  const fresh = await calculateAmountAndValidate(
    body.discountRemoved ? { ...request, discountCode: undefined } : request,
    "buyer",
  );
  expect(fresh.amount).toBe(body.newTotalPaise);
}

beforeEach(() => {
  stored = quarterOff;
  tx.discountCode.findUnique.mockImplementation(async () => stored);
  arrangeMarketplaceMentorship(LIST_PAISE);
});

describe("a code that can no longer be used at the commit", () => {
  it.each<[string, Partial<StoredCode>, Partial<StoredCode> | null]>([
    ["disabled", {}, { isActive: false }],
    ["past its expiry", {}, { expiresAt: new Date(Date.now() - 1_000) }],
    ["deleted", {}, null],
  ])(
    "is refused when %s, with the ₹2,000 the order costs without it, and its use is not spent",
    async (_label, atPricing, change) => {
      const priced = await pricedThenChanged(atPricing, change);
      expect(priced.amount).toBeLessThan(LIST_PAISE);

      await expectPriceChanged(priced, {
        newTotalPaise: LIST_PAISE,
        discountRemoved: true,
      });
    },
  );

  it("is refused when disabled even if it took nothing off the order", async () => {
    // A ₹0 cap is the one stored code that takes nothing: a fixed code is at least one paise.
    const priced = await pricedThenChanged(
      { maxDiscountPaise: 0 },
      { isActive: false },
    );
    expect(priced.amount).toBe(LIST_PAISE);

    await expectPriceChanged(priced, {
      newTotalPaise: LIST_PAISE,
      discountRemoved: true,
    });
  });
});

describe("a code edited so the buyer's total changes", () => {
  it.each<[string, Partial<StoredCode>, number]>([
    ["a flat ₹300, so ₹1,700", flat(30_000), 170_000],
    ["10%, so ₹1,800", { percentBps: 1000 }, 180_000],
    ["a ₹50 cap, so ₹1,950", { maxDiscountPaise: 5_000 }, 195_000],
  ])(
    "is refused when 25%% becomes %s, and its use is not spent",
    async (_label, change, newTotalPaise) => {
      const priced = await pricedThenChanged({}, change);
      expect(priced.amount).toBe(QUOTED_PAISE);

      await expectPriceChanged(priced, {
        newTotalPaise,
        discountRemoved: false,
      });
    },
  );

  it("is refused with the ₹1,800 a referred first-time buyer pays once the welcome discount replaces the dead code", async () => {
    arrangeReferredFirstPurchase();
    const priced = await pricedThenChanged({}, { isActive: false });
    // A code rides instead of the welcome discount: 25% held to ₹329.20.
    expect(priced.amount).toBe(QUOTED_PAISE);

    await expectPriceChanged(priced, {
      newTotalPaise: 180_000,
      discountRemoved: true,
    });
  });

  describe("on an order that spends referral credit from a ₹300 balance", () => {
    const withCredits = { ...checkout, useReferralCredits: true };
    beforeEach(() => {
      tx.referralCredit.findMany.mockResolvedValue([
        { remainingAmountPaise: 30_000 },
      ]);
    });

    it("is refused with ₹1,700 when the dead code's ₹200 leaves room for the whole balance", async () => {
      // 10% takes ₹200 and ₹129.20 of credit fills the rest of the floor: ₹1,670.80 to pay.
      const priced = await pricedThenChanged(
        { percentBps: 1000 },
        { isActive: false },
        withCredits,
      );
      expect(priced.creditsApplied).toBe(12_920);
      expect(priced.amount).toBe(QUOTED_PAISE);

      await expectPriceChanged(
        priced,
        { newTotalPaise: 170_000, discountRemoved: true },
        withCredits,
      );
    });

    it("is refused with the same ₹1,670.80 when a flat ₹100 becomes ₹150 and the credit it leaves room for shrinks", async () => {
      // ₹100 off and ₹229.20 of credit; at ₹150 off the floor leaves ₹179.20 of credit.
      const priced = await pricedThenChanged(
        flat(10_000),
        flat(15_000),
        withCredits,
      );
      expect(priced.creditsApplied).toBe(22_920);
      expect(priced.amount).toBe(QUOTED_PAISE);

      await expectPriceChanged(
        priced,
        { newTotalPaise: QUOTED_PAISE, discountRemoved: false },
        withCredits,
      );
      await expect(commit(priced, withCredits)).rejects.toMatchObject({
        totalUnchanged: true,
      });
    });
  });

  it("is still refused as exhausted when another buyer took its last use", async () => {
    const priced = await pricedThenChanged({ maxUses: 1 }, { currentUses: 1 });

    await expect(commit(priced)).rejects.toMatchObject({
      httpStatus: 409,
      code: "DISCOUNT_EXHAUSTED",
    });
    expect(tx.discountCode.update).not.toHaveBeenCalled();
  });
});

describe("a commit that waits for the code's row lock", () => {
  afterEach(() => vi.useRealTimers());

  it("takes the lock the use increment takes before it reads the code", async () => {
    const priced = await pricedThenChanged({}, {});
    const steps: string[] = [];
    tx.$executeRaw.mockImplementation(async () => steps.push("lock"));
    tx.discountCode.findUnique.mockImplementation(async () => {
      steps.push("read");
      return stored;
    });

    await commit(priced);

    expect(steps).toEqual(["lock", "read"]);
    const [sql, id] = tx.$executeRaw.mock.calls[0] as [string[], string];
    expect(sql.join("$1")).toBe(
      'SELECT 1 FROM "DiscountCode" WHERE id = $1 FOR NO KEY UPDATE',
    );
    expect(id).toBe("dc-1");
  });

  it("is refused with the ₹2,000 full price when the wait ends after the code's expiry, and no use is spent", async () => {
    freezeDateAt(new Date().toISOString());
    const expiresAt = new Date(Date.now() + 60_000);
    const priced = await pricedThenChanged({ expiresAt }, {});
    expect(priced.amount).toBe(QUOTED_PAISE);
    // Another writer holds the row and lets go without changing it, a second after the expiry.
    tx.$executeRaw.mockImplementation(async () => {
      vi.setSystemTime(expiresAt.getTime() + 1_000);
      return 1;
    });

    await expectPriceChanged(priced, {
      newTotalPaise: LIST_PAISE,
      discountRemoved: true,
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("commits when the wait ends a second before the code's expiry", async () => {
    freezeDateAt(new Date().toISOString());
    const expiresAt = new Date(Date.now() + 60_000);
    const priced = await pricedThenChanged({ expiresAt }, {});
    tx.$executeRaw.mockImplementation(async () => {
      vi.setSystemTime(expiresAt.getTime() - 1_000);
      return 1;
    });

    await expect(commit(priced)).resolves.toMatchObject({
      actualCreditsApplied: 0,
    });
    expect(tx.discountCode.update).toHaveBeenCalledTimes(1);
  });
});

describe("on a GST-registered platform", () => {
  runAsRegisteredPlatform();

  // 18% GST on the discounted price; the floor is the ₹400 fee less ₹83.55 on ₹2,360.
  it("quotes ₹1,986.59 and refuses a flat ₹300 with ₹2,006.00, GST included", async () => {
    const priced = await pricedThenChanged({}, flat(30_000));
    expect(priced.amount).toBe(198_659);
    expect(priced.taxAmount).toBe(30_304);

    await expectPriceChanged(priced, {
      newTotalPaise: 200_600,
      discountRemoved: false,
    });
  });

  it("refuses a disabled code with the ₹2,360.00 the order costs without it", async () => {
    const priced = await pricedThenChanged({}, { isActive: false });
    expect(priced.amount).toBe(198_659);

    await expectPriceChanged(priced, {
      newTotalPaise: 236_000,
      discountRemoved: true,
    });
  });
});

describe("a new total under the ₹1 gateway minimum", () => {
  // A ₹1.10 plan: the 22 paise fee less the 4 paise gateway estimate funds 18 paise of promo.
  beforeEach(() => arrangeMarketplaceMentorship(110));

  it("is refused the way the pricing read refuses it, not shown as 99 paise, when a flat 10 paise becomes 11", async () => {
    const priced = await pricedThenChanged(flat(10), flat(11));
    expect(priced.amount).toBe(100);
    const belowMinimum =
      "Final checkout amount (99 paise) is below the ₹1 minimum";

    await expect(commit(priced)).rejects.toThrow(belowMinimum);
    expect(tx.discountCode.update).not.toHaveBeenCalled();
    await expect(calculateAmountAndValidate(checkout, "buyer")).rejects.toThrow(
      belowMinimum,
    );
  });

  it("still carries a new total of ₹1.01 when the flat 10 paise becomes 9", async () => {
    const priced = await pricedThenChanged(flat(10), flat(9));
    expect(priced.amount).toBe(100);

    await expectPriceChanged(priced, {
      newTotalPaise: 101,
      discountRemoved: false,
    });
  });
});

describe("a code that gives the buyer the same total at the commit", () => {
  it.each<[string, Partial<StoredCode>, Partial<StoredCode>]>([
    ["an unchanged 25% code", {}, {}],
    ["an unchanged code its own cap limits", { maxDiscountPaise: 5_000 }, {}],
    ["an unchanged fixed-amount code", flat(10_000), {}],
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
    ["25% edited to a flat ₹500, both held to ₹329.20", {}, flat(50_000)],
    ["25% edited to 50%, both held to ₹329.20", {}, { percentBps: 5000 }],
  ])(
    "commits %s and spends exactly one use",
    async (_label, atPricing, change) => {
      const priced = await pricedThenChanged(atPricing, change);
      expect(priced.amount).toBeLessThan(LIST_PAISE);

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

  it("commits at the quoted total when the expert is granted a fee waiver after pricing, without reading it", async () => {
    const priced = await pricedThenChanged({}, {});
    tx.expertFeeWaiver.findFirst.mockClear();
    tx.expertFeeWaiver.findFirst.mockResolvedValue({ id: "w-1" });

    await expect(commit(priced)).resolves.toMatchObject({
      actualCreditsApplied: 0,
    });
    expect(priced.amount).toBe(QUOTED_PAISE);
    expect(tx.discountCode.update).toHaveBeenCalledTimes(1);
    expect(tx.expertFeeWaiver.findFirst).not.toHaveBeenCalled();
  });

  it("commits an unchanged code on an order that also spends referral credit", async () => {
    const withCredits = { ...checkout, useReferralCredits: true };
    tx.referralCredit.findMany.mockResolvedValue([
      { remainingAmountPaise: 20_000 },
    ]);
    const priced = await pricedThenChanged(
      { percentBps: 1000 },
      {},
      withCredits,
    );
    expect(priced.creditsApplied).toBe(12_920);

    await expect(commit(priced, withCredits)).resolves.toMatchObject({
      actualCreditsApplied: 12_920,
    });
    expect(tx.discountCode.update).toHaveBeenCalledTimes(1);
    expect(applyCredits).toHaveBeenCalledTimes(1);
  });
});

it("resumes an order already minted with the code without reading the code again", async () => {
  const priced = await calculateAmountAndValidate(checkout, "buyer");
  const openedAt = new Date(Date.now() - 10 * 60_000);
  const offering = {
    sessionsPerWeek: 1,
    sessionDurationInHours: 1,
    durationInMonths: 1,
    durationInWeeks: null,
  };
  tx.payment.findMany.mockResolvedValue([
    {
      id: "pay-open",
      paymentIntent: "order_open",
      amountPaise: priced.amount,
      currency: "INR",
      isMockPayment: false,
      expiresAt: new Date(Date.now() + 20 * 60_000),
      discountCodeId: "dc-1",
      appointment: {
        occurrences: [],
        mentorship: {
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
    },
  ]);

  // The code is disabled after the order was minted.
  stored = { ...quarterOff, isActive: false };
  tx.discountCode.findUnique.mockClear();

  const { reusable, supersede } = await findReusablePendingOrderPayment(
    tx as unknown as Tx,
    {
      ...openOrderTargetOf(
        checkout,
        "buyer",
        null,
        priced.mentorshipSchedulingPeriod,
      )!,
      expectedAmountPaise: priced.amount,
      expectedDiscountCodeId: priced.discountCodeId,
    },
  );

  expect(reusable).toMatchObject({
    id: "pay-open",
    amountPaise: priced.amount,
  });
  expect(supersede).toEqual([]);
  expect(tx.discountCode.findUnique).not.toHaveBeenCalled();
  expect(tx.$executeRaw).not.toHaveBeenCalled();
});
