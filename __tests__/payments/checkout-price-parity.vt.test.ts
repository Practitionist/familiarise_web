/**
 * @vitest-environment node
 */

/**
 * #1167 — the price the buyer reads and the price the server charges.
 *
 * The checkout pages compute their own breakdown with `app/checkout/plans/math`
 * and render it; `/api/checkout` computes the amount it actually mints an order
 * for, independently. Nothing had ever compared the two, so any drift between
 * them showed up as a buyer being charged something other than what the page
 * said.
 *
 * #1319 — this suite used to transcribe the server's order of operations,
 * because the derivation lived inside `createCheckoutSession`'s Prisma
 * transaction and could not be imported without standing up prisma, razorpay
 * and stripe. It no longer does. `deriveCheckoutAmount` is the real function
 * `calculateAmountAndValidate` calls, extracted whole into
 * `lib/payments/pricing/derive-checkout-amount.ts`, and it is what this file
 * imports. A change to the server's sequencing, its rounding, its discount cap
 * or its credit floor now fails here directly rather than passing against a
 * copy that nobody remembered to update.
 */

import { describe, expect, it, vi } from "vitest";
import { calculatePricing } from "@/app/checkout/plans/math";
import { deriveCheckoutAmount } from "@/lib/payments/pricing/derive-checkout-amount";
import { MIN_CREDIT_REDEMPTION_PAISE } from "@/lib/referrals/constants";

/** A full take, so the profitability floor stays out of the way of the arithmetic under test. */
const PROMO_FEE_BPS = 10_000;

type ServerInputs = {
  /** Plan price in paise. */
  basePaise: number;
  discount?:
    | { type: "PERCENTAGE"; value: number; maxDiscountPaise?: number | null }
    | { type: "FIXED_AMOUNT"; value: number };
  creditsAvailablePaise?: number;
};

type Amounts = {
  taxPaise: number;
  creditsPaise: number;
  totalPaise: number;
  discountPaise: number;
};

/**
 * The server's real derivation, called exactly as `calculateAmountAndValidate`
 * calls it: the discount record it passes has already been re-validated
 * against the database, and the credit balance arrives through the same lazy
 * resolver the transaction uses.
 */
async function serverAmount(input: ServerInputs): Promise<Amounts> {
  const derived = await deriveCheckoutAmount({
    basePaise: input.basePaise,
    gstRegime: "REGISTERED",
    serviceType: "CONSULTING",
    discount: input.discount
      ? {
          discountType: input.discount.type,
          // The scenario names whole percent; the code stores basis points.
          percentBps:
            input.discount.type === "PERCENTAGE"
              ? input.discount.value * 100
              : null,
          amountPaise:
            input.discount.type === "FIXED_AMOUNT"
              ? input.discount.value
              : null,
          maxDiscountPaise:
            input.discount.type === "PERCENTAGE"
              ? (input.discount.maxDiscountPaise ?? null)
              : null,
        }
      : null,
    useReferralCredits: true,
    creditCapBps: 10_000,
    promoFeeBps: PROMO_FEE_BPS,
    resolveAvailableCreditsPaise: () => input.creditsAvailablePaise ?? 0,
  });
  return {
    taxPaise: derived.taxAmount,
    creditsPaise: derived.creditsApplied,
    totalPaise: derived.amount,
    discountPaise: derived.discountPaise,
  };
}

/** The same booking as the checkout page computes it. */
function clientAmount(input: ServerInputs): Amounts {
  const breakdown = calculatePricing(input.basePaise, {
    discountPercent:
      input.discount?.type === "PERCENTAGE" && !input.discount.maxDiscountPaise
        ? input.discount.value / 100
        : 0,
    // The pages prefer the API's pre-computed `discountAmount` whenever the
    // validate endpoint returns one, which is how a capped percentage arrives.
    discountAmount:
      input.discount?.type === "FIXED_AMOUNT"
        ? input.discount.value
        : input.discount?.type === "PERCENTAGE" &&
            input.discount.maxDiscountPaise
          ? Math.min(
              Math.round((input.basePaise * input.discount.value) / 100),
              input.discount.maxDiscountPaise,
            )
          : undefined,
    creditsApplied: input.creditsAvailablePaise ?? 0,
    creditCapBps: 10_000,
    promoFeeBps: PROMO_FEE_BPS,
    gstRegistered: true,
  });
  return {
    taxPaise: breakdown.taxAmount,
    creditsPaise: breakdown.creditsApplied,
    totalPaise: breakdown.total,
    discountPaise: breakdown.discountAmount,
  };
}

/**
 * One paise. The two sides round differently by construction — the client keeps
 * two decimal places of a paise value (`Math.round(x * 100) / 100`) while the
 * server rounds to whole paise — so equality is the wrong assertion and a
 * tolerance wider than a paise would hide a real divergence.
 */
const ONE_PAISE = 1;

const FIXTURES: Array<{ name: string; input: ServerInputs }> = [
  {
    name: "base price, domestic",
    input: { basePaise: 500000 },
  },
  {
    name: "base price with a fractional GST result",
    input: { basePaise: 123457 },
  },
  {
    name: "percentage discount, domestic",
    input: {
      basePaise: 500000,
      discount: { type: "PERCENTAGE", value: 15 },
    },
  },
  {
    name: "percentage discount hitting its maxDiscountPaise cap",
    input: {
      basePaise: 500000,
      discount: { type: "PERCENTAGE", value: 50, maxDiscountPaise: 100000 },
    },
  },
  {
    name: "fixed-amount discount, domestic",
    input: {
      basePaise: 500000,
      discount: { type: "FIXED_AMOUNT", value: 75000 },
    },
  },
  {
    name: "fixed-amount discount larger than the price",
    input: {
      basePaise: 40000,
      discount: { type: "FIXED_AMOUNT", value: 90000 },
    },
  },
  {
    name: "credits applied above the redemption floor",
    input: {
      basePaise: 500000,
      creditsAvailablePaise: 100000,
    },
  },
  {
    name: "credits covering the whole tax-inclusive total",
    input: {
      basePaise: 500000,
      creditsAvailablePaise: 10000000,
    },
  },
  {
    name: "discount and credits together",
    input: {
      basePaise: 800000,
      discount: { type: "PERCENTAGE", value: 10 },
      creditsAvailablePaise: 150000,
    },
  },
];

describe("checkout price parity — page math vs server derivation", () => {
  it.each(FIXTURES)("$name: totals agree", async ({ input }) => {
    const client = clientAmount(input);
    const server = await serverAmount(input);
    expect(Math.abs(client.totalPaise - server.totalPaise)).toBeLessThanOrEqual(
      ONE_PAISE,
    );
  });

  it.each(FIXTURES)("$name: tax agrees", async ({ input }) => {
    const client = clientAmount(input);
    const server = await serverAmount(input);
    expect(Math.abs(client.taxPaise - server.taxPaise)).toBeLessThanOrEqual(
      ONE_PAISE,
    );
  });

  it.each(FIXTURES)("$name: the discount taken agrees", async ({ input }) => {
    const client = clientAmount(input);
    const server = await serverAmount(input);
    expect(
      Math.abs(client.discountPaise - server.discountPaise),
    ).toBeLessThanOrEqual(ONE_PAISE);
  });

  it.each(FIXTURES)("$name: credits applied agree", async ({ input }) => {
    const client = clientAmount(input);
    const server = await serverAmount(input);
    expect(
      Math.abs(client.creditsPaise - server.creditsPaise),
    ).toBeLessThanOrEqual(ONE_PAISE);
  });
});

describe("checkout price parity — the edges that actually move money", () => {
  it("charges 18% GST on the DISCOUNTED base, not the list price", async () => {
    const input: ServerInputs = {
      basePaise: 100000,
      discount: { type: "FIXED_AMOUNT", value: 20000 },
    };
    // 18% of ₹800, not of ₹1000.
    expect((await serverAmount(input)).taxPaise).toBe(14400);
    expect(clientAmount(input).taxPaise).toBe(14400);
  });

  it("never lets a discount drive the total below the gateway estimate", async () => {
    const input: ServerInputs = {
      basePaise: 40000,
      discount: { type: "FIXED_AMOUNT", value: 90000 },
    };
    // The floor keeps ceil(3.54 % of ₹472) = 1,671 paise: base 1,671 plus GST 301.
    expect((await serverAmount(input)).totalPaise).toBe(1972);
    expect(Math.abs(clientAmount(input).totalPaise - 1972)).toBeLessThanOrEqual(
      ONE_PAISE,
    );
  });

  it("never applies more credit than the promo cap allows", async () => {
    const input: ServerInputs = {
      basePaise: 500000,
      creditsAvailablePaise: 99_999_999,
    };
    // Credits stop at the list price less the gateway estimate (20,886 on ₹5,900), so the tax stays.
    expect((await serverAmount(input)).totalPaise).toBe(110886);
    expect(clientAmount(input).totalPaise).toBe(110886);
  });

  it("leaves the earnings base at the list price, not the charged price", async () => {
    // Discounts and credits are platform-funded; the consultant accrues on the
    // plan's list price, so the derivation has to keep that number distinct.
    const derived = await deriveCheckoutAmount({
      basePaise: 500000,
      gstRegime: "REGISTERED",
      discount: {
        discountType: "PERCENTAGE",
        percentBps: 1000,
        amountPaise: null,
      },
      useReferralCredits: true,
      creditCapBps: 10_000,
      promoFeeBps: PROMO_FEE_BPS,
      resolveAvailableCreditsPaise: () => 100000,
    });
    expect(derived.originalAmount).toBe(500000);
    expect(derived.discountPaise).toBe(50000);
    expect(derived.discountedAmount).toBe(450000);
    expect(derived.taxAmount).toBe(81000);
    expect(derived.taxedAmount).toBe(531000);
    expect(derived.creditsApplied).toBe(100000);
    expect(derived.amount).toBe(431000);
  });

  it("never reads the credit balance for an order under the floor", async () => {
    // The lazy resolver is what keeps the balance out of the checkout
    // transaction's read set when the order could not spend a credit anyway.
    const resolve = vi.fn(() => 20000);
    await deriveCheckoutAmount({
      basePaise: 30000, // ₹300 + 18% = ₹354, below the floor
      gstRegime: "REGISTERED",
      useReferralCredits: true,
      resolveAvailableCreditsPaise: resolve,
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  /**
   * #1592 S-P1-04 — the pages now apply the same ₹500 redemption floor the
   * server does (app/checkout/plans/math.ts imports MIN_CREDIT_REDEMPTION_PAISE),
   * so a preview below the floor never shows a credit the charge will not
   * honour. This used to be the one recorded divergence in this suite.
   */
  it("applies the ₹500 credit-redemption floor on both sides", async () => {
    const input: ServerInputs = {
      basePaise: 30000, // ₹300 + 18% = ₹354, below the floor
      creditsAvailablePaise: 20000,
    };
    const server = await serverAmount(input);
    const client = clientAmount(input);

    expect(server.totalPaise).toBeLessThan(MIN_CREDIT_REDEMPTION_PAISE);
    expect(server.creditsPaise).toBe(0);
    expect(client.creditsPaise).toBe(0);
    expect(client.totalPaise).toBe(server.totalPaise);
  });

  it("rejects a stored percentage outside 1–100 rather than pricing it", async () => {
    await expect(
      deriveCheckoutAmount({
        basePaise: 500000,
        gstRegime: "REGISTERED",
        discount: {
          discountType: "PERCENTAGE",
          percentBps: 15_000,
          amountPaise: null,
        },
      }),
    ).rejects.toThrow(/Invalid discount code/);
  });
});
