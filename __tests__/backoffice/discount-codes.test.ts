/**
 * Discount codes outside the routes: the one normalising function checkout and
 * the console share, a code's state, what the list says a code gives, and the
 * bodies the form submits.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  createDiscountBody,
  discountFormValues,
  editDiscountBody,
  type DiscountFormValues,
} from "@/components/dashboard/backoffice/pricing/discount-code-form";
import {
  describeDiscount,
  describeUses,
  discountCodeState,
  discountCodeStateWhere,
  discountCodeTextSchema,
  discountTermsLocked,
  discountTermsRefusal,
  type DiscountCodeRow,
} from "@/lib/backoffice/discount-codes";
import { bpsAsPercent, percentToBps } from "@/lib/backoffice/fee-percent";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";
import { computeDiscountPaise } from "@/lib/payments/pricing/derive-checkout-amount";
import { normalizeDiscountCode } from "@/lib/payments/pricing/discount-code";

const NOW = new Date("2026-12-10T06:30:00.000Z");
const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

describe("the code's stored form", () => {
  it.each([
    ["welcome10", "WELCOME10"],
    ["  Welcome10 ", "WELCOME10"],
    ["FLAT-200", "FLAT-200"],
  ])("normalises %j to %j", (typed, storedForm) => {
    expect(normalizeDiscountCode(typed)).toBe(storedForm);
  });

  it("a code the console stores is the one a buyer's typing looks up", () => {
    const created = discountCodeTextSchema.parse(" welcome10 ");
    for (const typed of ["welcome10", "WELCOME10", " Welcome10  "]) {
      expect(normalizeDiscountCode(typed)).toBe(created);
    }
    // Stored form is a fixed point, so a second pass finds the same row.
    expect(normalizeDiscountCode(created)).toBe(created);
  });

  it("checkout and the code preview both look the code up through that function", () => {
    for (const file of [
      "lib/payments/checkout/pricing.ts",
      "app/api/payments/discounts/validate/route.ts",
    ]) {
      expect(read(file)).toMatch(
        /discountCode\.findUnique\(\{\s*where: \{ code: normalizeDiscountCode\(/,
      );
    }
  });

  it.each(["AB", "WEL COME", "SAVE%10", "", "A".repeat(33)])(
    "refuses %j as a code",
    (typed) => {
      expect(discountCodeTextSchema.safeParse(typed).success).toBe(false);
    },
  );
});

describe("what checkout accepts", () => {
  it.each([
    [
      {
        discountType: "PERCENTAGE",
        percentBps: 100,
        amountPaise: null,
        maxDiscountPaise: null,
      },
    ],
    [
      {
        discountType: "PERCENTAGE",
        percentBps: 10_000,
        amountPaise: null,
        maxDiscountPaise: 1,
      },
    ],
    [
      {
        discountType: "FIXED_AMOUNT",
        percentBps: null,
        amountPaise: 1,
        maxDiscountPaise: null,
      },
    ],
  ] as const)("accepts %j, and checkout prices it", (terms) => {
    expect(discountTermsRefusal(terms)).toBeNull();
    expect(() => computeDiscountPaise(100_000, terms)).not.toThrow();
  });

  it.each([
    [
      {
        discountType: "PERCENTAGE",
        percentBps: 0,
        amountPaise: null,
        maxDiscountPaise: null,
      },
    ],
    [
      {
        discountType: "PERCENTAGE",
        percentBps: 10_100,
        amountPaise: null,
        maxDiscountPaise: null,
      },
    ],
    [
      {
        discountType: "PERCENTAGE",
        percentBps: 1000,
        amountPaise: 500,
        maxDiscountPaise: null,
      },
    ],
    [
      {
        discountType: "FIXED_AMOUNT",
        percentBps: 1000,
        amountPaise: null,
        maxDiscountPaise: null,
      },
    ],
  ] as const)("refuses %j, which checkout would throw on", (terms) => {
    expect(discountTermsRefusal(terms)).not.toBeNull();
    expect(() => computeDiscountPaise(100_000, terms)).toThrow();
  });

  it("refuses a cap on a fixed amount and a fixed amount of nothing", () => {
    expect(
      discountTermsRefusal({
        discountType: "FIXED_AMOUNT",
        percentBps: null,
        amountPaise: 20_000,
        maxDiscountPaise: 10_000,
      }),
    ).toBe("Only a percentage code takes a cap.");
    expect(
      discountTermsRefusal({
        discountType: "FIXED_AMOUNT",
        percentBps: null,
        amountPaise: 0,
        maxDiscountPaise: null,
      }),
    ).not.toBeNull();
  });
});

describe("a code's state", () => {
  const code = {
    isActive: true,
    expiresAt: null,
    maxUses: null,
    currentUses: 0,
  };

  it.each([
    ["Active with no expiry or limit", code, "ACTIVE"],
    [
      "Active with uses left",
      { ...code, maxUses: 5, currentUses: 4 },
      "ACTIVE",
    ],
    [
      "Active until the instant it expires",
      { ...code, expiresAt: NOW.toISOString() },
      "ACTIVE",
    ],
    ["Paused", { ...code, isActive: false }, "PAUSED"],
    [
      "Expired once the expiry has passed",
      { ...code, expiresAt: "2026-12-10T06:29:59.000Z" },
      "EXPIRED",
    ],
    [
      "Used up at the limit",
      { ...code, maxUses: 5, currentUses: 5 },
      "USED_UP",
    ],
    [
      "Paused before expired, as checkout refuses it",
      { ...code, isActive: false, expiresAt: "2020-01-01T00:00:00.000Z" },
      "PAUSED",
    ],
    [
      "Expired before used up",
      {
        ...code,
        expiresAt: "2020-01-01T00:00:00.000Z",
        maxUses: 1,
        currentUses: 1,
      },
      "EXPIRED",
    ],
  ] as const)("%s", (_name, row, state) => {
    expect(discountCodeState(row, NOW)).toBe(state);
  });

  it("the list filter for each state selects what the state function names", () => {
    const column = "maxUses column" as never;
    expect(discountCodeStateWhere("PAUSED", NOW, column)).toEqual({
      isActive: false,
    });
    expect(discountCodeStateWhere("EXPIRED", NOW, column)).toEqual({
      isActive: true,
      expiresAt: { lt: NOW },
    });
    const notExpired = {
      OR: [{ expiresAt: null }, { expiresAt: { gte: NOW } }],
    };
    expect(discountCodeStateWhere("USED_UP", NOW, column)).toEqual({
      isActive: true,
      AND: [
        notExpired,
        { maxUses: { not: null }, currentUses: { gte: column } },
      ],
    });
    expect(discountCodeStateWhere("ACTIVE", NOW, column)).toEqual({
      isActive: true,
      AND: [
        notExpired,
        { OR: [{ maxUses: null }, { currentUses: { lt: column } }] },
      ],
    });
  });

  it("locks the terms after a counted use or a payment that references the code", () => {
    expect(
      discountTermsLocked({ currentUses: 0, referencedByPayment: false }),
    ).toBe(false);
    expect(
      discountTermsLocked({ currentUses: 1, referencedByPayment: false }),
    ).toBe(true);
    expect(
      discountTermsLocked({ currentUses: 0, referencedByPayment: true }),
    ).toBe(true);
  });
});

describe("what the list says", () => {
  it.each([
    [
      {
        discountType: "PERCENTAGE",
        percentBps: 1000,
        amountPaise: null,
        maxDiscountPaise: 30_000,
      },
      "10% off, up to ₹300",
    ],
    [
      {
        discountType: "PERCENTAGE",
        percentBps: 1000,
        amountPaise: null,
        maxDiscountPaise: null,
      },
      "10% off",
    ],
    [
      {
        discountType: "PERCENTAGE",
        percentBps: 2150,
        amountPaise: null,
        maxDiscountPaise: null,
      },
      "21.5% off",
    ],
    [
      {
        discountType: "FIXED_AMOUNT",
        percentBps: null,
        amountPaise: 20_000,
        maxDiscountPaise: null,
      },
      "₹200 off",
    ],
    [
      {
        discountType: "FIXED_AMOUNT",
        percentBps: null,
        amountPaise: 19_950,
        maxDiscountPaise: null,
      },
      "₹199.50 off",
    ],
  ] as const)("%j gives %j", (terms, words) => {
    expect(describeDiscount(terms)).toBe(words);
  });

  it("counts uses against the limit when there is one", () => {
    expect(describeUses({ currentUses: 12, maxUses: 100 })).toBe("12 of 100");
    expect(describeUses({ currentUses: 12, maxUses: null })).toBe("12");
  });
});

describe("exact conversions", () => {
  it.each([
    [1250, "12.5%"],
    [1500, "15%"],
    [1255, "12.55%"],
    [5, "0.05%"],
    [0, "0%"],
  ])("shows %i basis points as %s", (bps, text) => {
    expect(bpsAsPercent(bps)).toBe(text);
  });

  it.each([
    ["12.5", 1250],
    ["15", 1500],
    ["0.07", 7],
    ["12.555", null],
    ["1e1", null],
  ])('reads "$0"% as $1 basis points', (text, bps) => {
    expect(percentToBps(text)).toBe(bps);
  });

  it.each([0, 5, 50, 100, 12_345, 100_000, 199_950])(
    "shows %i paise as rupees that read back exactly",
    (paise) => {
      expect(rupeesToPaise(paiseToRupees(paise))).toBe(paise);
    },
  );

  it("drops trailing zeros from the rupee text", () => {
    expect(paiseToRupees(100_000)).toBe("1000");
    expect(paiseToRupees(123_450)).toBe("1234.5");
    expect(paiseToRupees(5)).toBe("0.05");
  });
});

describe("the form's request bodies", () => {
  const reason = "Launch campaign";
  const blank: DiscountFormValues = {
    ...discountFormValues(null),
    code: " welcome10 ",
    description: " Welcome offer ",
    value: "10",
    reason,
  };
  const row: DiscountCodeRow = {
    id: "c-1",
    code: "WELCOME10",
    description: "Welcome offer",
    discountType: "PERCENTAGE",
    percentBps: 1000,
    amountPaise: null,
    currency: "INR",
    isActive: true,
    expiresAt: "2027-01-01T12:00:30.000Z",
    maxUses: 100,
    currentUses: 0,
    maxDiscountPaise: 30_000,
    referencedByPayment: false,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  const opened = { ...discountFormValues(row), reason };

  it("creates a percentage code, converting the cap from rupees and the expiry from IST", () => {
    expect(
      createDiscountBody(
        { ...blank, cap: "300", maxUses: "100", expiresAt: "2027-01-01T17:30" },
        NOW,
      ),
    ).toEqual({
      code: "WELCOME10",
      description: "Welcome offer",
      discountType: "PERCENTAGE",
      percentBps: 1000,
      amountPaise: null,
      maxDiscountPaise: 30_000,
      maxUses: 100,
      expiresAt: "2027-01-01T12:00:00.000Z",
      reason,
    });
  });

  it("creates a fixed amount in exact paise and drops a cap typed before the type changed", () => {
    expect(
      createDiscountBody(
        { ...blank, discountType: "FIXED_AMOUNT", value: "199.95", cap: "50" },
        NOW,
      ),
    ).toMatchObject({
      discountType: "FIXED_AMOUNT",
      percentBps: null,
      amountPaise: 19_995,
      maxDiscountPaise: null,
      maxUses: null,
      expiresAt: null,
    });
  });

  it.each([
    ["a percentage with a decimal", { value: "12.5" }],
    ["a percentage above 100", { value: "101" }],
    [
      "rupees with three decimals",
      { discountType: "FIXED_AMOUNT", value: "1.005" },
    ],
    ["a cap that is not rupees", { cap: "lots" }],
    ["a use limit of zero", { maxUses: "0" }],
    ["an expiry in the past", { expiresAt: "2026-01-01T10:00" }],
    ["a short reason", { reason: "ok" }],
    ["a code with a space", { code: "wel come" }],
  ] as const)("refuses %s with a message, not a body", (_name, change) => {
    expect(typeof createDiscountBody({ ...blank, ...change }, NOW)).toBe(
      "string",
    );
  });

  it("an edit submits only what changed, so an untouched field is never written back", () => {
    expect(editDiscountBody(row, { ...opened, maxUses: "50" }, NOW)).toEqual({
      maxUses: 50,
      seen: { maxUses: row.maxUses },
      reason,
    });
    expect(
      editDiscountBody(
        row,
        { ...opened, cap: "", description: "Extended" },
        NOW,
      ),
    ).toEqual({
      maxDiscountPaise: null,
      description: "Extended",
      seen: {
        maxDiscountPaise: row.maxDiscountPaise,
        description: row.description,
      },
      reason,
    });
  });

  it("an edit that changes the type submits the new value and clears the old one and the cap", () => {
    expect(
      editDiscountBody(
        row,
        { ...opened, discountType: "FIXED_AMOUNT", value: "200" },
        NOW,
      ),
    ).toEqual({
      discountType: "FIXED_AMOUNT",
      percentBps: null,
      amountPaise: 20_000,
      maxDiscountPaise: null,
      seen: {
        discountType: row.discountType,
        percentBps: row.percentBps,
        amountPaise: row.amountPaise,
        maxDiscountPaise: row.maxDiscountPaise,
      },
      reason,
    });
    expect(editDiscountBody(row, { ...opened, value: "15" }, NOW)).toEqual({
      percentBps: 1500,
      seen: { percentBps: row.percentBps },
      reason,
    });
  });

  it("opens a stored fractional percent as it is, and an edit that leaves it alone does not re-read it", () => {
    const fractional = { ...row, percentBps: 2150 };
    const values = { ...discountFormValues(fractional), reason };
    expect(values.value).toBe("21.5");
    expect(
      editDiscountBody(fractional, { ...values, maxUses: "50" }, NOW),
    ).toEqual({ maxUses: 50, seen: { maxUses: row.maxUses }, reason });
    // Typed again, the field takes a whole percent only.
    expect(
      editDiscountBody(fractional, { ...values, value: "22.5" }, NOW),
    ).toBe("A percentage is a whole number from 1 to 100.");
  });

  it("an untouched expiry with seconds is not a change", () => {
    expect(editDiscountBody(row, opened, NOW)).toBe("Nothing has changed.");
  });

  it("a used code never submits its code, type or value", () => {
    const used = { ...row, currentUses: 3 };
    expect(
      editDiscountBody(
        used,
        { ...opened, code: "OTHER", value: "50", maxUses: "" },
        NOW,
      ),
    ).toEqual({ maxUses: null, seen: { maxUses: row.maxUses }, reason });
    expect(
      editDiscountBody({ ...row, referencedByPayment: true }, opened, NOW),
    ).toBe("Nothing has changed.");
  });

  it("refuses a use limit below the uses already counted", () => {
    expect(
      editDiscountBody(
        { ...row, currentUses: 12 },
        { ...opened, maxUses: "11" },
        NOW,
      ),
    ).toBe("This code has been used 12 times, so its limit cannot be lower.");
  });
});
