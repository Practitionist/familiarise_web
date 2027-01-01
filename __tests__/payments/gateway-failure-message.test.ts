/**
 * @vitest-environment node
 */

/** A failed Razorpay payment is worded by its reason, then its code, and only an unworded one is reported. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const captureMessage = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureMessage }));

import {
  gatewayFailureMessage,
  reportUnmappedGatewayFailure,
} from "@/lib/payments/gateway-failure-message";

beforeEach(() => captureMessage.mockClear());

// One reason from each group, with the words that name what happened.
const CASES: [string, RegExp][] = [
  [
    "international_transaction_not_allowed",
    /Indian debit or credit card, UPI or net banking/,
  ],
  ["card_declined", /bank declined this payment/],
  ["payment_declined", /bank declined this payment/],
  ["insufficient_funds", /isn't enough money/],
  ["transaction_daily_limit_exceeded", /over a limit/],
  ["authentication_failed", /OTP or PIN/],
  ["incorrect_otp", /OTP or PIN/],
  ["incorrect_cvv", /card details didn't match/],
  ["payment_cancelled", /You cancelled the payment/],
  ["payment_timed_out", /took too long/],
  ["payment_collect_request_expired", /UPI request expired/],
  ["invalid_vpa", /UPI ID wasn't found/],
  ["payment_method_not_enabled", /isn't available here/],
  ["bank_not_available", /bank or payment app had a problem/],
];

describe("gatewayFailureMessage", () => {
  it.each(CASES)("words %s", (reason, words) => {
    const message = gatewayFailureMessage({
      code: "BAD_REQUEST_ERROR",
      reason,
      description: "Payment failed",
    });
    expect(message).toEqual({
      description: expect.stringMatching(words),
      known: true,
    });
  });

  it("reads the reason, not the description", () => {
    expect(
      gatewayFailureMessage({
        reason: "insufficient_funds",
        description: "Your payment was declined",
      }).description,
    ).toMatch(/isn't enough money/);
  });

  it("falls back to the code when the reason is not worded", () => {
    expect(
      gatewayFailureMessage({ code: "GATEWAY_ERROR", reason: "something_new" }),
    ).toEqual({
      description: expect.stringMatching(/bank or payment app had a problem/),
      known: true,
    });
  });

  it("gives an unknown failure a neutral sentence with the payment id for support", () => {
    expect(
      gatewayFailureMessage({
        code: "BAD_REQUEST_ERROR",
        reason: "something_new",
        description: "Some raw gateway text",
        metadata: { payment_id: "pay_29QQoUBi66xm2f" },
      }),
    ).toEqual({
      description:
        "Try again, or choose another payment method. If it keeps failing, contact support and quote pay_29QQoUBi66xm2f.",
      known: false,
    });
    expect(gatewayFailureMessage(undefined).known).toBe(false);
  });
});

describe("reportUnmappedGatewayFailure", () => {
  it("reports nothing for a reason that is worded", () => {
    reportUnmappedGatewayFailure({ reason: "card_declined" }, "checkout");
    reportUnmappedGatewayFailure({ code: "SERVER_ERROR" }, "checkout");
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it("reports an unworded reason although its code is worded, and says whether it reported", () => {
    const report = (error: { code?: string; reason?: string }) =>
      reportUnmappedGatewayFailure(error, "digital-product");
    expect(report({ code: "BAD_REQUEST_ERROR", reason: "card_declined" })).toBe(
      false,
    );
    expect(report({ code: "GATEWAY_ERROR", reason: "something_new" })).toBe(
      true,
    );
    expect(captureMessage).toHaveBeenCalledTimes(1);
  });

  it("reports an unworded reason once, grouped by that reason", () => {
    reportUnmappedGatewayFailure(
      {
        code: "BAD_REQUEST_ERROR",
        reason: "something_new",
        metadata: { payment_id: "pay_1" },
      },
      "wallet-top-up",
    );
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith(
      "Razorpay payment.failed with an unmapped reason",
      expect.objectContaining({
        level: "warning",
        fingerprint: ["razorpay-unmapped-failure", "something_new"],
        tags: expect.objectContaining({ surface: "wallet-top-up" }),
        extra: {
          reason: "something_new",
          code: "BAD_REQUEST_ERROR",
          paymentId: "pay_1",
        },
      }),
    );
  });
});
