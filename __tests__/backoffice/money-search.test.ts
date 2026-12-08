/**
 * The money lists' search box: a pasted gateway id, the payer's email or an
 * exact rupee amount each find the row, and one input is read one way.
 */

import {
  disputeSearchWhere,
  paymentSearchWhere,
  refundSearchWhere,
  searchAmountPaise,
} from "@/lib/backoffice/money-search";

const like = (value: string) => ({ contains: value, mode: "insensitive" });

describe("searchAmountPaise", () => {
  it.each([
    ["1200", 120_000],
    ["1,200", 120_000],
    ["1,20,000.50", 12_000_050],
    ["₹1,200", 120_000],
    ["₹ 99.5", 9_950],
    ["0", 0],
  ])("reads %s as %d paise", (text, paise) => {
    expect(searchAmountPaise(text)).toBe(paise);
  });

  it.each(["pay_Abc123", "asha@example.com", "12.345", "1200 rupees", ""])(
    "does not read %p as an amount",
    (text) => {
      expect(searchAmountPaise(text)).toBeNull();
    },
  );
});

describe("paymentSearchWhere", () => {
  it("finds a payment by the pay_ id the gateway and the payer quote", () => {
    expect(paymentSearchWhere(" pay_Abc123 ")).toEqual({
      gatewayPaymentId: like("pay_Abc123"),
    });
  });

  it("finds a payment by its order id", () => {
    expect(paymentSearchWhere("order_Xyz")).toEqual({
      paymentIntent: like("order_Xyz"),
    });
  });

  it("finds payments by the payer's email", () => {
    expect(paymentSearchWhere("asha@example.com")).toEqual({
      user: { email: like("asha@example.com") },
    });
  });

  it("finds payments of an exact rupee amount", () => {
    expect(paymentSearchWhere("1,200")).toEqual({ amountPaise: 120_000 });
  });

  it("tries both gateway ids and the email for free text, never the id column", () => {
    expect(paymentSearchWhere("abc")).toEqual({
      OR: [
        { paymentIntent: like("abc") },
        { gatewayPaymentId: like("abc") },
        { user: { email: like("abc") } },
      ],
    });
  });

  it("also tries the row id when the text is id-shaped, in its stored form", () => {
    const uuid = "0193A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B";
    expect(paymentSearchWhere(uuid).OR).toContainEqual({
      id: uuid.toLowerCase(),
    });
  });

  it("never matches an email for a viewer who may not read it", () => {
    const where = paymentSearchWhere("asha@example.com", { email: false });
    expect(JSON.stringify(where)).not.toContain("email");
  });
});

describe("refundSearchWhere", () => {
  it("finds a refund by its rfnd_ id", () => {
    expect(refundSearchWhere("rfnd_1")).toEqual({ refundId: like("rfnd_1") });
  });

  it("finds a refund by the payment id of the payment it came from", () => {
    expect(refundSearchWhere("pay_Abc123")).toEqual({
      OR: [
        { refundId: like("pay_Abc123") },
        { payment: { gatewayPaymentId: like("pay_Abc123") } },
      ],
    });
  });

  it("reads an amount as the refunded amount", () => {
    expect(refundSearchWhere("500")).toEqual({ amountPaise: 50_000 });
  });
});

describe("disputeSearchWhere", () => {
  it("finds a dispute by its disp_ id", () => {
    expect(disputeSearchWhere("disp_9")).toEqual({ disputeId: like("disp_9") });
  });

  it("finds a dispute by its payment's id, without the email for a read-only viewer", () => {
    const where = disputeSearchWhere("asha@example.com", { email: false });
    expect(JSON.stringify(where)).not.toContain("email");
    expect(disputeSearchWhere("pay_Abc123")).toMatchObject({
      OR: expect.arrayContaining([
        { payment: { gatewayPaymentId: like("pay_Abc123") } },
      ]),
    });
  });
});
