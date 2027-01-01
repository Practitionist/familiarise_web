/**
 * @vitest-environment node
 */

/**
 * The gates that decide real money on a consumer supply, every one of which
 * was open.
 *
 * 1. INR-only settlement. No row stores a currency: every amount is INR paise,
 *    so the gate is at the vendor boundary. A gateway order and a vendor code
 *    that is not INR are refused.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
import {
  assertInrSettlement,
  toSettlementCurrency,
} from "../../lib/payments/validation/currency-guards";

// #1396 — the Razorpay SDK is replaced wholesale so `createRazorpayOrder` can be
// called for real and the assertion observed at its true position: ahead of the
// client lookup and ahead of `orders.create`. Asserting that the spy was never
// called is the whole point — a guard placed after the SDK call would still
// throw and would still pass a naive "it throws" test.
const ordersCreate = vi.hoisted(() => vi.fn());
vi.mock("razorpay", () => ({
  __esModule: true,
  default: vi.fn().mockImplementation(function () {
    return {
      orders: { create: (...args: unknown[]) => ordersCreate(...args) },
    };
  }),
}));
import { assertGatewayUsable } from "../../lib/payments/validation/gateway-guards";
import {
  deriveConsumerInvoiceTax,
  deriveConsumerCreditNoteAmounts,
  mintConsumerInvoice,
  type ConsumerCreditNoteAmounts,
} from "../../lib/payments/billing/consumer-invoice";
import {
  getPlatformSupplier,
  resolveSupplierStateCode,
} from "../../lib/pdf/supplier";
import { REGISTERED_OFFICE } from "../../lib/company";

// The mint's fail-closed branch is the only I/O-bearing path pinned here; the
// supplier config, the system-event write and Sentry are all stubbed so the
// assertion is about the decision, not the plumbing.
vi.mock("../../lib/pdf/supplier", async () => ({
  ...(await vi.importActual<typeof import("../../lib/pdf/supplier")>(
    "../../lib/pdf/supplier",
  )),
  getPlatformSupplier: vi.fn(),
}));
vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn().mockResolvedValue(undefined);
  return {
    recordSystemError,
    recordSystemErrorSafe: recordSystemError,
  };
});
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
import { reportSentryMessage } from "../../lib/observability/report";
import { runOnRealMoney } from "../fixtures/gst-registered";

runOnRealMoney();

describe("a vendor currency code is checked against INR", () => {
  it("reads a missing code as INR and normalises case and padding", () => {
    expect(toSettlementCurrency(undefined)).toBe("INR");
    expect(toSettlementCurrency(" inr ")).toBe("INR");
  });

  it.each(["USD", "GBP", "", "XYZ"])(
    "refuses %j so the webhook dead-letters",
    (code) => {
      expect(() => toSettlementCurrency(code)).toThrow(/Unsupported currency/);
    },
  );
});

describe("settlement is INR at the gateway boundary (#1396)", () => {
  it("passes INR through", () => {
    expect(() =>
      assertInrSettlement("INR", "create a test order"),
    ).not.toThrow();
  });

  it("normalises before deciding, so lower case and padding still pass, and hands back the canonical code", () => {
    let result: string | undefined;
    expect(() => {
      result = assertInrSettlement(" inr ", "create a test order");
    }).not.toThrow();
    expect(result).toBe("INR");
  });

  it.each(["USD", "EUR", "GBP", "AED"])(
    "refuses %s with NON_INR_SETTLEMENT",
    (ccy) => {
      expect(() => assertInrSettlement(ccy, "create a test order")).toThrow(
        expect.objectContaining({ code: "NON_INR_SETTLEMENT" }),
      );
    },
  );

  it("refuses a code the platform cannot even represent", () => {
    // A currency outside the Prisma enum must fail the same way as a
    // representable-but-unsettleable one: both are non-INR settlement attempts.
    expect(() => assertInrSettlement("XYZ", "create a test order")).toThrow(
      expect.objectContaining({ code: "NON_INR_SETTLEMENT" }),
    );
  });

  it("stops a non-INR createRazorpayOrder before the SDK is called", async () => {
    // The reachable repro: a BillingAccount set to USD, whose currency the
    // wallet top-up route forwarded verbatim alongside an amount in INR paise.
    // Razorpay reads a non-INR amount in the target currency's own subunit, so
    // 100000 would have been a $1,000.00 order for an intended ₹1,000 top-up.
    process.env.RAZORPAY_KEY_ID ||= "rzp_test_stub";
    process.env.RAZORPAY_SECRET ||= "stub_secret";
    const { createRazorpayOrder } =
      await import("../../lib/payments/core/razorpay");

    await expect(
      createRazorpayOrder({
        amount: 100000,
        currency: "USD",
        metadata: { appointmentType: "CONSULTATION" },
        paymentGateway: "RAZORPAY",
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "NON_INR_SETTLEMENT" }));

    expect(ordersCreate).not.toHaveBeenCalled();
  });
});

describe("a gateway with no implementation is refused", () => {
  it("rejects STRIPE and leaves RAZORPAY open", () => {
    expect(() => assertGatewayUsable("STRIPE", "route a checkout")).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_GATEWAY" }),
    );
    expect(() =>
      assertGatewayUsable("RAZORPAY", "route a checkout"),
    ).not.toThrow();
  });
});

/**
 * 2. Place of supply for a consumer invoice. Sec 12(2)(b) IGST Act
 *    puts a B2C supply at the SUPPLIER's location when the recipient's
 *    address is not on record — the opposite of the B2B fallback, which
 *    reports IGST on an unknown buyer state as an audit signal. Getting that
 *    backwards files the tax under the wrong heads in the wrong state.
 */
describe("B2C place of supply (s.12(2)(b))", () => {
  // ₹1,000 + 18% GST, tax-inclusive.
  const CHARGED = { totalPaise: 118_000, taxAmountPaise: 18_000 };

  it("splits CGST and SGST when the buyer is in the supplier's state", () => {
    const tax = deriveConsumerInvoiceTax({
      ...CHARGED,
      buyerStateCode: "29",
      supplierStateCode: "KA",
    });
    expect(tax.igstPaise).toBe(0);
    expect(tax.cgstPaise + tax.sgstPaise).toBe(CHARGED.taxAmountPaise);
    expect(tax.placeOfSupply).toBe("29");
    expect(tax.placeOfSupplySource).toBe("DECLARED_AT_CHECKOUT");
    expect(
      tax.taxableValuePaise + tax.cgstPaise + tax.sgstPaise + tax.igstPaise,
    ).toBe(tax.totalPaise);
  });

  it("charges IGST only when the buyer is in another state", () => {
    const tax = deriveConsumerInvoiceTax({
      ...CHARGED,
      buyerStateCode: "27",
      supplierStateCode: "KA",
    });
    expect(tax.igstPaise).toBe(CHARGED.taxAmountPaise);
    expect(tax.cgstPaise).toBe(0);
    expect(tax.sgstPaise).toBe(0);
    expect(tax.placeOfSupply).toBe("27");
    expect(tax.placeOfSupplySource).toBe("DECLARED_AT_CHECKOUT");
    expect(tax.taxableValuePaise + tax.igstPaise).toBe(tax.totalPaise);
  });

  it("falls back to the supplier's own state for an older payment with no buyer state", () => {
    const tax = deriveConsumerInvoiceTax({
      ...CHARGED,
      buyerStateCode: null,
      supplierStateCode: "KA",
    });
    expect(tax.placeOfSupplySource).toBe("SUPPLIER_DEFAULT_12_2_B");
    expect(tax.igstPaise).toBe(0);
    expect(tax.placeOfSupply).toBe("29");
    expect(tax.cgstPaise + tax.sgstPaise).toBe(CHARGED.taxAmountPaise);
    expect(
      tax.taxableValuePaise + tax.cgstPaise + tax.sgstPaise + tax.igstPaise,
    ).toBe(tax.totalPaise);
  });

  it("gives the odd paise of an uneven tax to SGST", () => {
    // Every other fixture here charges an even tax, so the floor-CGST rule is
    // indistinguishable from a plain halving. This pins the residual: the two
    // heads must still sum to the tax the buyer was actually charged, because
    // that figure is what settlement credited to GST_PAYABLE.
    const tax = deriveConsumerInvoiceTax({
      totalPaise: 118_001,
      taxAmountPaise: 18_001,
      buyerStateCode: "29",
      supplierStateCode: "KA",
    });
    expect(tax.cgstPaise).toBe(9_000);
    expect(tax.sgstPaise).toBe(9_001);
    expect(tax.cgstPaise + tax.sgstPaise).toBe(18_001);
  });
});

/**
 * 3. The platform's own state. The first two digits of a GSTIN are the state
 *    of registration by law, so the GSTIN is authoritative and the registered
 *    office in lib/company.ts is only the fallback; a disagreement refuses.
 */
describe("the supplier's own state", () => {
  const HARYANA_GSTIN = "06AABCU9603R1ZM";
  const KARNATAKA_GSTIN = "29AABCU9603R1ZM";

  it("comes from the GSTIN and keeps a same-state supply intra-state", () => {
    const { stateCode, mismatch } = resolveSupplierStateCode(
      HARYANA_GSTIN,
      REGISTERED_OFFICE.stateCode,
    );
    expect(mismatch).toBeNull();
    expect(stateCode).toBe("06");

    const tax = deriveConsumerInvoiceTax({
      totalPaise: 118_000,
      taxAmountPaise: 18_000,
      buyerStateCode: "06",
      supplierStateCode: stateCode,
    });
    expect(tax.igstPaise).toBe(0);
    expect(tax.cgstPaise + tax.sgstPaise).toBe(18_000);
    expect(tax.placeOfSupply).toBe("06");
  });

  it("falls back to the registered office while no GSTIN is set", () => {
    expect(
      resolveSupplierStateCode(null, REGISTERED_OFFICE.stateCode).stateCode,
    ).toBe("06");
  });

  it("refuses to choose when the GSTIN contradicts the registered office", () => {
    const resolved = resolveSupplierStateCode(
      KARNATAKA_GSTIN,
      REGISTERED_OFFICE.stateCode,
    );
    expect(resolved.stateCode).toBeNull();
    expect(resolved.mismatch).toEqual({ fromGstin: "29", registered: "06" });
  });
});

describe("a payment with no declared state", () => {
  it("is invoiced on the buyer's profile state, recorded as PROFILE_ON_RECORD", async () => {
    (getPlatformSupplier as Mock).mockReturnValue({
      name: "Practitionist (OPC) Private Limited",
      gstin: "06AABCU9603R1ZM",
      address: "Gurgaon, Haryana",
    });
    const create = vi.fn(async function () {
      return { id: "inv_1" };
    });
    const tx = {
      consumerInvoice: { findUnique: vi.fn(async () => null), create },
      platformInvoiceCounter: {
        upsert: vi.fn(async function () {
          return { nextSeq: 2 };
        }),
      },
      payment: {
        findUnique: vi.fn(async function () {
          return {
            id: "pay_profile",
            amountPaise: 118_000,
            taxAmountPaise: 18_000,
            currency: "INR",
            paymentStatus: "SUCCEEDED",
            deletedAt: null,
            gstRegime: "REGISTERED",
            consumerStateCode: null,
            billableToOrgInvoiceId: null,
            createdAt: new Date("2027-08-10T06:00:00Z"),
            userId: "usr_1",
            legs: [{ source: "CARD" }],
            creditUsages: [],
            refunds: [],
            user: {
              id: "usr_1",
              name: "A Buyer",
              email: "buyer@example.com",
              address: null,
              city: null,
              learnerProfile: { billingStateCode: "27" },
            },
          };
        }),
      },
    } as unknown as Parameters<typeof mintConsumerInvoice>[0];

    await mintConsumerInvoice(tx, { paymentId: "pay_profile" });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          placeOfSupplySource: "PROFILE_ON_RECORD",
          buyerStateCode: "27",
          placeOfSupply: "27",
          igstPaise: 18_000,
        }),
      }),
    );
  });
});

describe("a capture whose payment was refunded before the invoice", () => {
  it("mints nothing and takes no number, because the refund could get no credit note", async () => {
    (getPlatformSupplier as Mock).mockReturnValue({
      name: "Familiarise",
      gstin: "29AABCU9603R1ZM",
      address: "Bengaluru, Karnataka",
    });
    const create = vi.fn(async function () {
      return { id: "inv_1" };
    });
    const counter = vi.fn(async function () {
      return { nextSeq: 2 };
    });
    const paymentFind = vi.fn(async function () {
      return {
        id: "pay_refunded",
        paymentStatus: "SUCCEEDED",
        deletedAt: null,
        billableToOrgInvoiceId: null,
        legs: [{ source: "CARD" }],
        creditUsages: [],
        refunds: [{ id: "rf_1" }],
      };
    });
    const tx = {
      consumerInvoice: { findUnique: vi.fn(async () => null), create },
      platformInvoiceCounter: { upsert: counter },
      payment: { findUnique: paymentFind },
    } as unknown as Parameters<typeof mintConsumerInvoice>[0];

    const result = await mintConsumerInvoice(tx, { paymentId: "pay_refunded" });

    expect(result.consumerInvoiceId).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(counter).not.toHaveBeenCalled();
    expect(paymentFind).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          refunds: expect.objectContaining({
            where: { status: { in: ["PENDING", "SUCCEEDED"] } },
          }),
        }),
      }),
    );
  });
});

/**
 * With PLATFORM_GSTIN unset the mint no-ops and logs once per process; the
 * healer's config-skip run row carries the signal, not Sentry.
 */
describe("the mint gate stays out of Sentry", () => {
  it("two mints with no supplier → no invoice and no Sentry message", async () => {
    (getPlatformSupplier as Mock).mockReturnValue(null);
    const create = vi.fn();
    const paymentRow = {
      id: "pay_unconfigured",
      amountPaise: 118_000,
      taxAmountPaise: 18_000,
      currency: "INR",
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
      gstRegime: "REGISTERED",
      consumerStateCode: "29",
      billableToOrgInvoiceId: null,
      createdAt: new Date("2027-08-10T06:00:00Z"),
      userId: "usr_1",
      legs: [],
      creditUsages: [],
      refunds: [],
      user: {
        id: "usr_1",
        name: "A Buyer",
        email: "buyer@example.com",
        address: null,
        city: null,
        learnerProfile: { billingStateCode: "29" },
      },
    };
    const tx = {
      consumerInvoice: {
        findUnique: vi.fn().mockResolvedValue(null),
        create,
      },
      payment: { findUnique: vi.fn().mockResolvedValue(paymentRow) },
    } as unknown as Parameters<typeof mintConsumerInvoice>[0];

    const first = await mintConsumerInvoice(tx, {
      paymentId: "pay_unconfigured",
    });
    const second = await mintConsumerInvoice(tx, {
      paymentId: "pay_unconfigured",
    });

    expect(first.consumerInvoiceId).toBeNull();
    expect(second.consumerInvoiceId).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });
});

/**
 * 4. Credit notes. A partial refund and a later lost chargeback are
 *    two idempotency keys against one invoice, so a per-note cap let them
 *    credit past 100% and understate the period's output tax. And flooring
 *    each head independently left the row short of its own total, which the
 *    register then flagged as a reconciliation warning.
 */
describe("consumer credit notes", () => {
  // ₹590.01 charged, ₹90.01 of it tax — an odd-paise invoice, split by the
  // invoice's own floor-CGST rule (CGST 4,500 / SGST 4,501).
  const INVOICE = {
    invoiceTotalPaise: 59_001,
    invoiceCgstPaise: 4_500,
    invoiceSgstPaise: 4_501,
    invoiceIgstPaise: 0,
  };

  const balances = (a: ConsumerCreditNoteAmounts): number =>
    a.taxableValuePaise + a.cgstPaise + a.sgstPaise + a.igstPaise;

  function credit(
    alreadyCreditedPaise: number,
    requestedPaise: number,
    alreadyCreditedTax = { cgstPaise: 0, sgstPaise: 0, igstPaise: 0 },
  ) {
    return deriveConsumerCreditNoteAmounts({
      ...INVOICE,
      alreadyCreditedPaise,
      alreadyCreditedTax,
      commercialGrossPaise: 0,
      requestedPaise,
    });
  }

  it("balances a one-third reversal and stays under every invoice head", () => {
    const derived = credit(0, 19_667);
    expect(derived.outcome).toBe("CREDIT");
    if (derived.outcome !== "CREDIT") return;
    expect(derived.amounts).toEqual({
      creditedTotalPaise: 19_667,
      taxableValuePaise: 16_667,
      cgstPaise: 1_500,
      sgstPaise: 1_500,
      igstPaise: 0,
    });
    expect(balances(derived.amounts)).toBe(19_667);
    expect(derived.amounts.cgstPaise).toBeLessThanOrEqual(
      INVOICE.invoiceCgstPaise,
    );
    expect(derived.amounts.sgstPaise).toBeLessThanOrEqual(
      INVOICE.invoiceSgstPaise,
    );
  });

  it("gives the odd credited paise of tax to SGST and the residual to the taxable value", () => {
    const derived = credit(0, 19_672);
    if (derived.outcome !== "CREDIT") throw new Error("expected a credit");
    expect(derived.amounts.cgstPaise).toBe(1_500);
    expect(derived.amounts.sgstPaise).toBe(1_501);
    expect(derived.amounts.taxableValuePaise).toBe(16_671);
    expect(balances(derived.amounts)).toBe(19_672);
  });

  it("caps the second note at the remainder and refuses the third", () => {
    // The first note of 30,000 carried CGST 2,288 and SGST 2,288.
    const second = credit(30_000, 40_000, {
      cgstPaise: 2_288,
      sgstPaise: 2_288,
      igstPaise: 0,
    });
    if (second.outcome !== "CREDIT") throw new Error("expected a credit");
    expect(second.amounts.creditedTotalPaise).toBe(29_001);
    expect(balances(second.amounts)).toBe(29_001);

    expect(
      credit(59_001, 1_000, {
        cgstPaise: 4_500,
        sgstPaise: 4_501,
        igstPaise: 0,
      }).outcome,
    ).toBe("FULLY_CREDITED");
  });
});
