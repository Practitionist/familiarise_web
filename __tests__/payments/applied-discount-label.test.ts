import { describe, expect, it } from "vitest";
import { appliedDiscountLabel } from "@/app/checkout/plans/math";

const fmt = (paise: number) => `₹${(paise / 100).toFixed(2)}`;

describe("appliedDiscountLabel", () => {
  it("shows the capped amount, not the code's face value", () => {
    expect(
      appliedDiscountLabel(
        {
          code: "BIG",
          discountType: "FIXED_AMOUNT",
          percentBps: null,
          amountPaise: 275_800,
          discountAmount: 37_192,
        },
        fmt,
      ),
    ).toEqual({ label: "₹371.92 off", limited: true });
  });

  it("shows a percentage code as rupees once priced, without a limit note", () => {
    expect(
      appliedDiscountLabel(
        {
          code: "TEN",
          discountType: "PERCENTAGE",
          percentBps: 1000,
          amountPaise: null,
          discountAmount: 10_000,
        },
        fmt,
      ),
    ).toEqual({ label: "₹100.00 off", limited: false });
  });

  it("falls back to the face value before the preview has priced it", () => {
    expect(
      appliedDiscountLabel(
        {
          code: "TEN",
          discountType: "PERCENTAGE",
          percentBps: 1000,
          amountPaise: null,
        },
        fmt,
      ),
    ).toEqual({ label: "10% off", limited: false });
  });

  it("notes a percentage code the floor held below its face value", () => {
    expect(
      appliedDiscountLabel(
        {
          code: "BIG",
          discountType: "PERCENTAGE",
          percentBps: 3700,
          amountPaise: null,
          discountAmount: 34_577,
        },
        fmt,
        196_021,
      ),
    ).toEqual({ label: "₹345.77 off", limited: true });
  });
});
