/**
 * @vitest-environment node
 */

/** What a buyer reads before checkout is what checkout charges. */

import { describe, expect, it } from "vitest";
import { referralCheckText } from "@/app/auth/signup/useReferralCodeCheck";
import { buyerDisplayPricePaise } from "@/lib/payments/pricing/display-price";
import { deriveCheckoutAmount } from "@/lib/payments/pricing/derive-checkout-amount";

describe.each([
  ["UNREGISTERED", false],
  ["REGISTERED", true],
] as const)("while the platform is %s for GST", (gstRegime, registered) => {
  it.each([15_000, 70_000, 100_000, 357_733, 4_683_355])(
    "a list price of %i paise is shown as the amount charged",
    async (basePaise) => {
      const { amount } = await deriveCheckoutAmount({ basePaise, gstRegime });
      expect(buyerDisplayPricePaise(basePaise, registered)).toBe(amount);
    },
  );
});

describe("the welcome discount promised at sign-up", () => {
  const order = (basePaise: number) =>
    deriveCheckoutAmount({
      basePaise,
      gstRegime: "UNREGISTERED",
      promoFeeBps: 2000,
      welcomeDiscount: { bps: 2000, maxPaise: 30_000, minOrderPaise: 50_000 },
    });

  it("comes off the first eligible booking itself", async () => {
    const { amount, welcomeDiscountPaise } = await order(100_000);
    expect(welcomeDiscountPaise).toBeGreaterThan(0);
    expect(amount).toBe(100_000 - welcomeDiscountPaise);
    for (const referrerName of ["Aarav", null]) {
      const text = referralCheckText({ state: "valid", referrerName });
      expect(text).toContain("comes off your first eligible booking");
      expect(text).not.toMatch(/bonus|after your first/);
    }
  });

  it("is not taken from a booking under the minimum, so the words say eligible", async () => {
    expect(await order(20_000)).toMatchObject({
      amount: 20_000,
      welcomeDiscountPaise: 0,
    });
  });
});
