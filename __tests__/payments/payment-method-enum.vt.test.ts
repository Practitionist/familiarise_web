/**
 * @vitest-environment node
 */

// Payment.paymentMethod is the instrument; the rail an organisation's money paid on is a leg.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";
import "../booking-algorithm/setup.vt";
import {
  buildCheckoutInput,
  buyerRow,
  eventPlanLookup,
  mintOrder,
  orgMember,
  silenceConsole,
  webinar,
} from "../booking/repro/checkout-harness/mocks/setup.vt";

vi.mock("../../lib/payments/checkout/commit/ledger", () => ({
  __esModule: true,
  recordSynchronousEarnings: vi.fn(async () => undefined),
}));

import { PaymentMethod } from "@prisma/client";
import { handleCheckout } from "../../lib/payments/checkout";
import { calls, resetDouble } from "../booking/repro/checkout-harness/setup";
import { gatewayPaymentMethod } from "../../lib/payments/webhooks/gateway-instrument";
import {
  isOrgFundedLegs,
  ORG_FUNDED_LEG_SOURCES,
} from "../../lib/payments/org-funded";
import {
  isFreePayment,
  paymentFunding,
  paymentRailLabel,
} from "../../lib/appointments/payment-display";

const ENUM_VALUES = Object.values(PaymentMethod);

describe("a gateway capture stores Razorpay's method as the instrument", () => {
  it.each([
    ["card", "CARD"],
    ["upi", "UPI"],
    ["netbanking", "NETBANKING"],
    ["emi", "EMI"],
    ["paylater", "PAYLATER"],
    ["bank_transfer", "BANK_TRANSFER"],
    ["wallet", "GATEWAY_WALLET"],
    ["cardless_emi", "CARD"],
    ["Not A Method", "CARD"],
    [undefined, "CARD"],
  ])("%s is %s", (method, stored) => {
    const value = gatewayPaymentMethod(method);
    expect(value).toBe(stored);
    expect(ENUM_VALUES).toContain(value);
  });
});

describe("the org-funded rail is a leg, never the instrument", () => {
  it("is the wallet, invoice-accrual and licence legs", () => {
    expect([...ORG_FUNDED_LEG_SOURCES].sort()).toEqual([
      "INVOICE_ACCRUAL",
      "LICENSE",
      "WALLET",
    ]);
    expect(isOrgFundedLegs([{ source: "WALLET" }])).toBe(true);
    expect(isOrgFundedLegs([{ source: "LICENSE" }])).toBe(true);
    // An overage accrual rides its own child payment; a card or credit leg is the member's.
    for (const source of [
      "CARD",
      "REFERRAL_CREDIT",
      "OVERAGE_INVOICE_ACCRUAL",
    ]) {
      expect(isOrgFundedLegs([{ source }])).toBe(false);
    }
    expect(isOrgFundedLegs([])).toBe(false);
    expect(isOrgFundedLegs(undefined)).toBe(false);
  });

  const row = (
    paymentMethod: PaymentMethod,
    legs: { source: string; amountPaise: number }[],
  ) => ({
    id: "p1",
    paymentStatus: "SUCCEEDED",
    paymentMethod,
    paymentGateway: "RAZORPAY",
    receiptUrl: null,
    consumerInvoice: null,
    legs,
    amountPaise: 0,
  });

  it("a wallet-funded booking has no instrument and reads as the organisation's", () => {
    const wallet = row("NONE", [{ source: "WALLET", amountPaise: 50_000 }]);
    expect(paymentFunding(wallet)).toBe("ORG");
    expect(paymentRailLabel(wallet)).toBe("organisation wallet");
    expect(isFreePayment(wallet)).toBe(false);
  });

  it("a free booking has no instrument and no leg, and reads as credits", () => {
    const free = row("NONE", []);
    expect(paymentFunding(free)).toBe("CREDITS");
    expect(paymentRailLabel(free)).toBe("credits");
    expect(isFreePayment(free)).toBe(true);
  });

  it("a gateway row with no leg yet is the payer's own", () => {
    expect(paymentFunding(row("UPI", []))).toBe("SELF");
  });
});

describe("checkout writes the instrument", () => {
  const webinarInput = (extra: Record<string, unknown> = {}) =>
    buildCheckoutInput({
      appointmentType: "WEBINAR",
      planId: "wplan-1",
      eventId: "web-1",
      consumerStateCode: "27",
      ...extra,
    });
  const buyerPaidWebinar = {
    "user.findUnique": () => buyerRow(),
    "webinar.findUnique": () => webinar,
    "webinarPlan.findUnique": eventPlanLookup,
    "cancellationPolicy.findUnique": () => ({ id: "policy-1" }),
  };
  const created = () =>
    (
      calls.find((c) => c.path === "payment.create")?.args as {
        data: { paymentMethod: string };
      }
    ).data.paymentMethod;
  const legSources = () =>
    calls
      .filter((c) => c.path === "paymentLeg.create")
      .map((c) => (c.args as { data: { source: string } }).data.source);

  beforeEach(() => {
    mintOrder("order_1");
    resetDouble(buyerPaidWebinar);
    silenceConsole();
  });
  afterEach(() => vi.restoreAllMocks());

  it("a buyer-paid checkout is CARD with a CARD leg", async () => {
    await handleCheckout(webinarInput(), "buyer");
    expect(created()).toBe("CARD");
    expect(legSources()).toEqual(["CARD"]);
  });

  it("a licence-funded checkout is NONE with a LICENSE leg", async () => {
    resetDouble({
      ...buyerPaidWebinar,
      ...orgMember("LICENSE"),
      "programAssignment.findUniqueOrThrow": () => ({
        program: { type: "LICENSED_SEAT", licensedSeatConfig: null },
      }),
    });
    await handleCheckout(webinarInput({ organizationId: "org-1" }), "buyer");
    expect(created()).toBe("NONE");
    expect(legSources()).toEqual(["LICENSE"]);
  });

  it("a free checkout is NONE with no leg", async () => {
    resetDouble({
      ...buyerPaidWebinar,
      "webinar.findUnique": () => ({
        ...webinar,
        webinarPlan: { ...webinar.webinarPlan, pricePaise: 0 },
      }),
    });
    await handleCheckout(webinarInput(), "buyer");
    expect(created()).toBe("NONE");
    expect(legSources()).toEqual([]);
  });
});

// Org-funded rails exist only for a GST-registered platform.
runAsRegisteredPlatform();
