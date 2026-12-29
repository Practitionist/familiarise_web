/**
 * The money lists' search box reads one input one way: an email is an email
 * whatever it starts with, a complete gateway id or row id is matched exactly
 * on its indexed column, a number is an amount, and only a fragment scans, and
 * says so, so the list can cap its count.
 */

import { describe, expect, it } from "vitest";
import {
  disputeSearch,
  PARTIAL_SEARCH_COUNT_CAP,
  paymentSearch,
  refundSearch,
  searchAmountPaise,
} from "@/lib/backoffice/money-search";

const UUID = "0193A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B";
const NOTHING = { id: { in: [] } };
const fragment = (value: string) => ({ contains: value, mode: "insensitive" });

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
    "does not read %j as an amount",
    (text) => {
      expect(searchAmountPaise(text)).toBeNull();
    },
  );
});

describe("paymentSearch", () => {
  it("matches a complete pay_ id exactly, on the unique column", () => {
    expect(paymentSearch(" pay_Abc123 ")).toEqual({
      where: { gatewayPaymentId: "pay_Abc123" },
      partial: false,
    });
  });

  it("matches a complete order id exactly", () => {
    expect(paymentSearch("order_Xyz")).toEqual({
      where: { paymentIntent: "order_Xyz" },
      partial: false,
    });
  });

  it("matches the payer's email exactly, as typed and lower-cased", () => {
    expect(paymentSearch("Asha@Example.com")).toEqual({
      where: {
        user: { email: { in: ["Asha@Example.com", "asha@example.com"] } },
      },
      partial: false,
    });
  });

  it("reads an email as an email even when it starts like a gateway id", () => {
    expect(paymentSearch("pay_asha@example.com").where).toEqual({
      user: { email: { in: ["pay_asha@example.com"] } },
    });
    expect(paymentSearch("order_desk@example.com").where).toEqual({
      user: { email: { in: ["order_desk@example.com"] } },
    });
  });

  it("matches nothing by email for a viewer who may not read payer emails", () => {
    expect(paymentSearch("asha@example.com", { email: false })).toEqual({
      where: NOTHING,
      partial: false,
    });
  });

  it("matches an exact rupee amount", () => {
    expect(paymentSearch("1,200").where).toEqual({ amountPaise: 120_000 });
  });

  it("matches an id-shaped text as the row id, in its stored form", () => {
    expect(paymentSearch(UUID)).toEqual({
      where: { id: UUID.toLowerCase() },
      partial: false,
    });
  });

  it("matches a fragment against both gateway ids and says it scans", () => {
    expect(paymentSearch("Abc123")).toEqual({
      where: {
        OR: [
          { paymentIntent: fragment("Abc123") },
          { gatewayPaymentId: fragment("Abc123") },
        ],
      },
      partial: true,
    });
  });

  it("matches a fragment as typed: LIKE wildcards in it are escaped", () => {
    const { where } = paymentSearch("ab_c%d");
    expect(where.OR).toContainEqual({
      gatewayPaymentId: fragment(String.raw`ab\_c\%d`),
    });
  });

  it("matches nothing for a fragment too short to bound", () => {
    expect(paymentSearch("abc")).toEqual({ where: NOTHING, partial: false });
  });

  it("caps a fragment search's count at a few hundred rows", () => {
    expect(PARTIAL_SEARCH_COUNT_CAP).toBe(500);
  });
});

describe("refundSearch", () => {
  it("matches a complete rfnd_ id exactly", () => {
    expect(refundSearch("rfnd_1")).toEqual({
      where: { refundId: "rfnd_1" },
      partial: false,
    });
  });

  it("finds a refund by the payment id of the payment it came from, exactly", () => {
    expect(refundSearch("pay_Abc123")).toEqual({
      where: { payment: { gatewayPaymentId: "pay_Abc123" } },
      partial: false,
    });
  });

  it("finds refunds by a payer email that starts like a refund id", () => {
    expect(refundSearch("rfnd_team@example.com").where).toEqual({
      payment: { user: { email: { in: ["rfnd_team@example.com"] } } },
    });
  });

  it("matches a row id as the refund or as its payment", () => {
    const id = UUID.toLowerCase();
    expect(refundSearch(UUID).where).toEqual({
      OR: [{ id }, { paymentId: id }],
    });
  });

  it("reads an amount as the refunded amount", () => {
    expect(refundSearch("500").where).toEqual({ amountPaise: 50_000 });
  });

  it("says a fragment scans", () => {
    expect(refundSearch("Abc123").partial).toBe(true);
  });
});

describe("disputeSearch", () => {
  it("matches a complete disp_ id exactly", () => {
    expect(disputeSearch("disp_9")).toEqual({
      where: { disputeId: "disp_9" },
      partial: false,
    });
  });

  it("finds disputes by a payer email that starts like a dispute id, only for a viewer sent emails", () => {
    const email = "disp_ops@example.com";
    expect(disputeSearch(email, { email: true }).where).toEqual({
      payment: { user: { email: { in: [email] } } },
    });
    expect(disputeSearch(email, { email: false }).where).toEqual({
      payment: NOTHING,
    });
  });

  it("finds a dispute by its payment's id", () => {
    const receipt = { gatewayPaymentId: "pay_Abc123" };
    expect(disputeSearch("pay_Abc123").where).toEqual({
      OR: [
        { payment: receipt },
        { walletTopUp: receipt },
        { invoiceReceipt: { reference: "pay_Abc123" } },
        { parkedCapture: receipt },
      ],
    });
  });
});
