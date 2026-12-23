/**
 * @vitest-environment node
 *
 * A discount code prices in basis points or paise: a 21 percent code is
 * `percentBps` 2100, so a ₹10,000 (1,000,000 paise) booking prices at ₹7,900;
 * a fixed code takes its paise, never more than the base; a code without the
 * value its type reads is refused.
 */
import { describe, expect, it } from "vitest";
import { appliedDiscountLabel } from "@/app/checkout/plans/math";
import { computeDiscountPaise } from "@/lib/payments/pricing/derive-checkout-amount";

const BASE = 1_000_000;

describe("computeDiscountPaise", () => {
  it("takes 21 percent of ₹10,000, leaving ₹7,900", () => {
    const off = computeDiscountPaise(BASE, {
      discountType: "PERCENTAGE",
      percentBps: 2100,
      amountPaise: null,
    });
    expect(off).toBe(210_000);
    expect(BASE - off).toBe(790_000);
  });

  it("prices a fractional percentage in basis points", () => {
    expect(
      computeDiscountPaise(BASE, {
        discountType: "PERCENTAGE",
        percentBps: 1250,
        amountPaise: null,
      }),
    ).toBe(125_000);
  });

  it("takes a fixed amount, capped at the base", () => {
    const fixed = (amountPaise: number) =>
      computeDiscountPaise(BASE, {
        discountType: "FIXED_AMOUNT",
        percentBps: null,
        amountPaise,
      });
    expect(fixed(224_785)).toBe(224_785);
    expect(fixed(2_000_000)).toBe(BASE);
  });

  it.each([
    ["a percentage code with no basis points", "PERCENTAGE", null, null],
    ["a percentage over 100", "PERCENTAGE", 10_001, null],
    ["a fixed code with no paise", "FIXED_AMOUNT", null, null],
  ] as const)("refuses %s", (_label, discountType, percentBps, amountPaise) => {
    expect(() =>
      computeDiscountPaise(BASE, { discountType, percentBps, amountPaise }),
    ).toThrow("Invalid discount code");
  });
});

describe("appliedDiscountLabel", () => {
  const fmt = (paise: number) => `₹${(paise / 100).toFixed(2)}`;

  it("labels an unpriced percentage code from its basis points", () => {
    expect(
      appliedDiscountLabel(
        {
          code: "HALF",
          discountType: "PERCENTAGE",
          percentBps: 1250,
          amountPaise: null,
        },
        fmt,
      ).label,
    ).toBe("12.5% off");
  });

  it("marks a priced percentage code limited only when the cap bit", () => {
    expect(
      appliedDiscountLabel(
        {
          code: "TWENTYONE",
          discountType: "PERCENTAGE",
          percentBps: 2100,
          amountPaise: null,
          discountAmount: 210_000,
        },
        fmt,
        BASE,
      ),
    ).toEqual({ label: "₹2100.00 off", limited: false });
  });
});
