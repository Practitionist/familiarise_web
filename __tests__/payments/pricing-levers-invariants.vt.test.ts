/**
 * @vitest-environment node
 */

/**
 * Every pricing lever combination keeps the platform's margin non-negative and
 * never touches the expert's share: regime × rail × pre-tax modifier × credits.
 */

import { describe, expect, it, vi } from "vitest";
import { calculatePricing } from "@/app/checkout/plans/math";
import { deriveCheckoutAmount } from "@/lib/payments/pricing/derive-checkout-amount";
import {
  GATEWAY_COST_BPS,
  platformFundedCapPaise,
} from "@/lib/payments/pricing/platform-funded-cap";
import { prorate } from "@/lib/payments/utils/money";
import { consumeFeeWaiver } from "@/lib/payments/pricing/platform-fee";
import {
  assertOrgBillingAvailable,
  currentGstRegime,
  type GstRegime,
} from "@/lib/payments/tax/gst-regime";
import type { WelcomeDiscount } from "@/lib/referrals/promo-math";

delete process.env.PLATFORM_LUT_NUMBER;
delete process.env.PLATFORM_LUT_VALID_TILL;
delete process.env.PLATFORM_GSTIN;

/** What resolveCheckoutAttribution hands each rail (programme caps at 20%, ₹500). */
const RAILS = [
  { name: "marketplace", platformBps: 2000, orgBps: 0, fundsPromo: true },
  { name: "own-link", platformBps: 1000, orgBps: 0, fundsPromo: true },
  { name: "host-org", platformBps: 1000, orgBps: 1000, fundsPromo: false },
  // A live waiver zeroes the fee at capture, so the take funds nothing.
  { name: "fee-waiver", platformBps: 0, orgBps: 0, fundsPromo: false },
] as const;

const MODIFIERS = ["none", "percent-code", "fixed-code", "welcome"] as const;
const REGIMES: GstRegime[] = ["REGISTERED", "UNREGISTERED"];
const LISTS = [60_000, 100_000, 1_234_567];

const cases = REGIMES.flatMap((regime) =>
  RAILS.flatMap((rail) =>
    MODIFIERS.flatMap((modifier) =>
      [0, 10_000_000].flatMap((creditsPaise) =>
        LISTS.map((list) => ({ regime, rail, modifier, creditsPaise, list })),
      ),
    ),
  ),
);

describe("pricing levers invariants", () => {
  it.each(cases)(
    "$regime $rail.name $modifier credits=$creditsPaise list=$list",
    async ({ regime, rail, modifier, creditsPaise, list }) => {
      const promoFeeBps = rail.fundsPromo ? rail.platformBps : 0;
      const welcome: WelcomeDiscount | null =
        modifier === "welcome" && rail.fundsPromo
          ? { bps: rail.platformBps, maxPaise: 50_000, minOrderPaise: 0 }
          : null;
      const discount =
        modifier === "percent-code"
          ? {
              discountType: "PERCENTAGE" as const,
              percentBps: 2500,
              amountPaise: null,
            }
          : modifier === "fixed-code"
            ? {
                discountType: "FIXED_AMOUNT" as const,
                percentBps: null,
                amountPaise: 30_000,
              }
            : null;
      const creditCapBps = rail.fundsPromo ? rail.platformBps : 0;

      const d = await deriveCheckoutAmount({
        basePaise: list,
        gstRegime: regime,
        discount,
        welcomeDiscount: welcome,
        creditCapBps,
        promoFeeBps,
        useReferralCredits: creditsPaise > 0,
        resolveAvailableCreditsPaise: () => creditsPaise,
      });

      // Settlement reads the earnings base: the fee and the expert's share come off it.
      const settle = (gross: number) => {
        const fee = prorate(gross, rail.platformBps, 10_000);
        const expertBps = 10_000 - rail.platformBps - rail.orgBps;
        const expert =
          rail.orgBps > 0 ? prorate(gross, expertBps, 10_000) : gross - fee;
        return { fee, expert, org: gross - fee - expert };
      };
      const shares = settle(d.originalAmount);
      const gatewayPaise = prorate(d.amount, GATEWAY_COST_BPS, 10_000, "ceil");
      const platformNet =
        d.amount - d.taxAmount - shares.expert - shares.org - gatewayPaise;

      expect(shares).toEqual(settle(list));
      // A take that cannot fund promo carries none; checkout refuses a code on a zero cap.
      const promoSpend = d.discountPaise + d.creditsApplied;
      expect(rail.fundsPromo ? 0 : d.platformFundedCapPaise + promoSpend).toBe(
        0,
      );
      // A waived order keeps no fee, so its margin is the gateway's cut by design.
      expect(rail.platformBps > 0 ? platformNet : 0).toBeGreaterThanOrEqual(0);
      expect(d.amount).toBe(d.taxedAmount - d.creditsApplied);
      expect(d.discountedAmount).toBe(list - d.discountPaise);
      expect(d.discountPaise + d.creditsApplied).toBeLessThanOrEqual(
        platformFundedCapPaise({
          listPaise: list,
          platformFeeBps: promoFeeBps,
          gstRegistered: regime === "REGISTERED",
        }),
      );
      expect(d.taxAmount).toBe(
        regime === "REGISTERED"
          ? prorate(list - d.discountPaise, 18, 100, "round")
          : 0,
      );

      // The checkout preview quotes the server's total (it keeps two decimals of a paise).
      const preview = calculatePricing(list, {
        discountPercent: discount?.discountType === "PERCENTAGE" ? 0.25 : 0,
        discountAmount:
          discount?.discountType === "FIXED_AMOUNT"
            ? (discount.amountPaise ?? undefined)
            : undefined,
        creditsApplied: creditsPaise,
        welcomeDiscount: welcome,
        creditCapBps,
        promoFeeBps,
        gstRegistered: regime === "REGISTERED",
      });
      expect(Math.abs(preview.total - d.amount)).toBeLessThanOrEqual(1);
    },
  );

  it.each([
    [
      "a code that took something off",
      { discountCodeId: "dc_1", amountPaise: 99_330 },
      false,
    ],
    [
      "a code that took nothing off",
      { discountCodeId: "dc_1", amountPaise: 118_000 },
      true,
    ],
    [
      "a welcome discount",
      { welcomeDiscountPaise: 15_822, amountPaise: 99_330 },
      false,
    ],
    [
      "a referral credit leg",
      { legs: [{ amountPaise: 5_000 }], amountPaise: 113_000 },
      false,
    ],
    ["no promo", { amountPaise: 118_000 }, true],
  ])(
    "spends a fee waiver at capture only without promo: %s",
    async (_name, row, spends) => {
      const updateMany = vi.fn(async function () {
        return { count: 1 };
      });
      const tx = {
        expertFeeWaiver: {
          findFirst: async () => ({ id: "w_1" }),
          updateMany,
        },
        payment: {
          findUnique: async () => ({
            originalAmountPaise: 100_000,
            taxAmountPaise: 18_000,
            discountCodeId: null,
            welcomeDiscountPaise: null,
            legs: [],
            ...row,
          }),
        },
      } as unknown as Parameters<typeof consumeFeeWaiver>[0];
      expect(await consumeFeeWaiver(tx, "cp_1", "pay_1")).toBe(spends);
      expect(updateMany).toHaveBeenCalledTimes(spends ? 1 : 0);
    },
  );

  it("previews no welcome discount or credits until referral pricing loads", () => {
    const preview = calculatePricing(100_000, {
      welcomeDiscount: { bps: 2000, maxPaise: 50_000, minOrderPaise: 0 },
      creditsApplied: 10_000_000,
      creditCapBps: 2000,
      gstRegistered: true,
    });
    expect(preview).toMatchObject({
      discountAmount: 0,
      creditsApplied: 0,
      total: 118_000,
    });
  });

  it("derives the regime from PLATFORM_GSTIN and fails closed on a bad one", () => {
    expect(currentGstRegime()).toBe("UNREGISTERED");
    expect(() => assertOrgBillingAvailable("UNREGISTERED")).toThrow(
      expect.objectContaining({ code: "GST_REGISTRATION_REQUIRED" }),
    );
    process.env.PLATFORM_GSTIN = "29ABCDE1234F1Z5";
    try {
      expect(() => currentGstRegime()).toThrow(
        expect.objectContaining({ code: "GST_CONFIG_INVALID" }),
      );
    } finally {
      delete process.env.PLATFORM_GSTIN;
    }
  });

  it("prices the ₹1,000 marketplace referral order of the decision record", async () => {
    const d = await deriveCheckoutAmount({
      basePaise: 100_000,
      gstRegime: "REGISTERED",
      welcomeDiscount: { bps: 2000, maxPaise: 50_000, minOrderPaise: 0 },
      creditCapBps: 2000,
      promoFeeBps: 2000,
    });
    expect(d).toMatchObject({
      platformFundedCapPaise: 15_822,
      welcomeDiscountPaise: 15_822,
      taxAmount: 15_152,
      amount: 99_330,
    });
  });
});
