/**
 * @vitest-environment node
 */

// A price that rose after the page showed it is refused with the new total before any order
// exists; a code turned off or expired is priced as no code, and a lower charge goes through.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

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

import { calculateAmountAndValidate } from "@/lib/payments/checkout/pricing";
import { assertShownTotalStillHolds } from "@/lib/payments/checkout/shown-total";
import { classifyError } from "@/lib/errors/classification/payment-error-classification";
import { checkoutSchema, type CheckoutInput } from "@/schemas/checkout";
import { checkoutRequestFingerprint } from "@/lib/payments/operations/checkout-replay";
import {
  arrangeMarketplaceMentorship,
  pricingTx as tx,
} from "../fixtures/checkout-pricing-world";

/** A ₹2,000 plan at a 20% fee on an unregistered platform: no GST on the order. */
const LIST_PAISE = 200_000;

const checkout: CheckoutInput = {
  appointmentType: "MENTORSHIP",
  planId: "0196f0a0-0000-7000-8000-000000000001",
  paymentGateway: "RAZORPAY",
  schedulingPeriodStartsAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  discountCode: "SAVE",
};

/** 10% off, no cap, no expiry, unlimited uses: the page shows ₹1,800. */
const tenOff = {
  id: "dc-1",
  isActive: true,
  expiresAt: null as Date | null,
  maxUses: null as number | null,
  currentUses: 0,
  discountType: "PERCENTAGE",
  percentBps: 1000 as number | null,
  amountPaise: null as number | null,
  maxDiscountPaise: null as number | null,
  currency: "INR",
};
const SHOWN_PAISE = 180_000;

let stored: typeof tenOff = tenOff;

beforeEach(() => {
  stored = tenOff;
  tx.discountCode.findUnique.mockImplementation(async () => stored);
  arrangeMarketplaceMentorship(LIST_PAISE);
});

/** Prices the checkout now and judges it against `shownTotalPaise`; null is a page that sent none. */
async function judge(
  shownTotalPaise: number | null = SHOWN_PAISE,
  orgSponsored = false,
) {
  const priced = await calculateAmountAndValidate(checkout, "buyer");
  return {
    priced,
    run: () =>
      assertShownTotalStillHolds({
        amountPaise: priced.amount,
        currency: priced.currency,
        discountDropped: priced.discountDropped,
        shownTotalPaise: shownTotalPaise ?? undefined,
        orgSponsored,
      }),
  };
}

/** What `run` throws, or undefined when it lets the checkout through. */
function refusalOf(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("pricing a code that was turned off or ran out of time", () => {
  it.each([
    ["turned off", { isActive: false }],
    ["past its expiry", { expiresAt: new Date(Date.now() - 1_000) }],
  ])(
    "prices the order with no code when the code is %s",
    async (_label, change) => {
      stored = { ...tenOff, ...change };
      const priced = await calculateAmountAndValidate(checkout, "buyer");
      expect(priced.discountDropped).toBe(true);
      expect(priced.discountCodeId).toBeNull();
      expect(priced.amount).toBe(LIST_PAISE);
    },
  );

  it("prices a live code as before", async () => {
    const priced = await calculateAmountAndValidate(checkout, "buyer");
    expect(priced.discountDropped).toBe(false);
    expect(priced.discountCodeId).toBe("dc-1");
    expect(priced.amount).toBe(SHOWN_PAISE);
  });
});

describe("the shown total against the fresh price", () => {
  it("refuses a dropped code with the ₹2,000 it now costs, as a typed 409", async () => {
    stored = { ...tenOff, isActive: false };
    const { run } = await judge();
    const refusal = refusalOf(run);
    expect(refusal).toMatchObject({
      code: "DISCOUNT_PRICE_CHANGED",
      httpStatus: 409,
      newTotalPaise: LIST_PAISE,
      previousTotalPaise: SHOWN_PAISE,
      currency: "INR",
      discountRemoved: true,
      totalUnchanged: false,
    });
    expect(classifyError(refusal)).toMatchObject({
      httpStatus: 409,
      errorType: "DISCOUNT_PRICE_CHANGED_ERROR",
    });
  });

  it("refuses a dropped code from a page that sent no total", async () => {
    stored = { ...tenOff, expiresAt: new Date(Date.now() - 1_000) };
    const { run } = await judge(null);
    expect(refusalOf(run)).toMatchObject({
      discountRemoved: true,
      totalUnchanged: false,
    });
  });

  it("refuses a code edited to 5% with the ₹1,900 it now costs", async () => {
    stored = { ...tenOff, percentBps: 500 };
    const { run } = await judge();
    expect(refusalOf(run)).toMatchObject({
      code: "DISCOUNT_PRICE_CHANGED",
      newTotalPaise: 190_000,
      previousTotalPaise: SHOWN_PAISE,
      discountRemoved: false,
      totalUnchanged: false,
    });
  });

  it("lets a code edited to 20% through: the buyer pays less than shown", async () => {
    stored = { ...tenOff, percentBps: 2000 };
    const { priced, run } = await judge();
    expect(priced.amount).toBeLessThan(SHOWN_PAISE);
    expect(refusalOf(run)).toBeUndefined();
  });

  it("lets a one-paise rise through, the page's rounding", async () => {
    const { run } = await judge(SHOWN_PAISE - 1);
    expect(refusalOf(run)).toBeUndefined();
  });

  it("refuses a rise of two paise", async () => {
    const { run } = await judge(SHOWN_PAISE - 2);
    expect(refusalOf(run)).toMatchObject({ newTotalPaise: SHOWN_PAISE });
  });

  it("does not judge a page that sent no total", async () => {
    stored = { ...tenOff, percentBps: 500 };
    const { run } = await judge(null);
    expect(refusalOf(run)).toBeUndefined();
  });

  it("does not judge an organisation-funded order, but still refuses its dropped code", async () => {
    stored = { ...tenOff, percentBps: 500 };
    expect(refusalOf((await judge(SHOWN_PAISE, true)).run)).toBeUndefined();
    stored = { ...tenOff, isActive: false };
    expect(refusalOf((await judge(SHOWN_PAISE, true)).run)).toMatchObject({
      discountRemoved: true,
    });
  });
});

describe("the request field", () => {
  it("accepts whole non-negative paise and refuses anything else", () => {
    const parse = (shownTotalPaise: unknown) =>
      checkoutSchema.safeParse({ ...checkout, shownTotalPaise }).success;
    expect(parse(180_000)).toBe(true);
    expect(parse(0)).toBe(true);
    expect(parse(-1)).toBe(false);
    expect(parse(1.5)).toBe(false);
  });

  it("is not part of the replay fingerprint, so a pressed-again Pay resumes its order", () => {
    expect(
      checkoutRequestFingerprint({ ...checkout, shownTotalPaise: 180_000 }),
    ).toBe(
      checkoutRequestFingerprint({ ...checkout, shownTotalPaise: 190_000 }),
    );
  });
});

it("is judged right after pricing, before the buyer-state check, any lock and any release", () => {
  const source = readFileSync(
    path.join(__dirname, "../../lib/payments/checkout/orchestrate.ts"),
    "utf8",
  );
  const priced = source.indexOf("await calculateAmountAndValidate(");
  const judged = source.indexOf("assertShownTotalStillHolds({");
  expect(priced).toBeGreaterThan(-1);
  expect(judged).toBeGreaterThan(priced);
  for (const later of [
    "consumerBuyerStateSchema.parse(validatedData)",
    "await acquireCheckoutLock(",
    "await releaseSupersededHolds(",
  ]) {
    expect(source.indexOf(later)).toBeGreaterThan(judged);
  }
});
