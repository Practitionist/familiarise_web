/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";

import { withAmountCurrency } from "@/lib/payments/settlement-currency";

describe("withAmountCurrency", () => {
  it("names the currency on every object that holds an amount, nested rows included", () => {
    const body = withAmountCurrency({
      total: 3,
      data: [
        {
          id: "a",
          amountPaise: 50_000,
          refunds: [{ amountPaise: 10_000 }],
          payment: { refundOwedPaise: null },
          meta: { title: "Intro call" },
        },
      ],
    });

    expect(body).toEqual({
      total: 3,
      data: [
        {
          id: "a",
          amountPaise: 50_000,
          currency: "INR",
          refunds: [{ amountPaise: 10_000, currency: "INR" }],
          payment: { refundOwedPaise: null, currency: "INR" },
          meta: { title: "Intro call" },
        },
      ],
    });
  });

  it("keeps a currency already there and leaves dates, scalars and error details alone", () => {
    const at = new Date("2027-01-01T00:00:00Z");
    const body = withAmountCurrency({
      capture: { amountPaise: 100, currency: "USD" },
      at,
      detail: { fieldErrors: { amountPaise: ["Too small"] } },
    });

    expect(body.capture.currency).toBe("USD");
    expect(body.at).toBe(at);
    expect(body.detail).toEqual({
      fieldErrors: { amountPaise: ["Too small"] },
    });
    expect("currency" in body).toBe(false);
    expect(withAmountCurrency(null)).toBeNull();
    expect(withAmountCurrency(42)).toBe(42);
  });
});
