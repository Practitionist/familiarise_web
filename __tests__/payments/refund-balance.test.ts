/**
 * @vitest-environment node
 */

/**
 * #689 — recording/resource access keys off SUCCEEDED payments, but a refund
 * never flips paymentStatus (the enum has no REFUNDED). These pin the shared
 * refund-aware entitlement: a fully-refunded buyer loses access, a partially
 * refunded one keeps it, and FAILED/CANCELLED refunds don't count.
 */

import { describe, expect, it } from "vitest";
import { RefundStatus } from "@prisma/client";
import {
  isFullyRefundedPurchase,
  isPartialCreditReturn,
  isPaymentEntitled,
  refundedPaise,
} from "@/lib/payments/utils/refund-balance";

describe("refundedPaise", () => {
  it("counts SUCCEEDED and PENDING refunds, ignores FAILED/CANCELLED", () => {
    expect(
      refundedPaise([
        { amountPaise: 300, status: RefundStatus.SUCCEEDED },
        { amountPaise: 200, status: RefundStatus.PENDING },
        { amountPaise: 999, status: RefundStatus.FAILED },
        { amountPaise: 999, status: RefundStatus.CANCELLED },
      ]),
    ).toBe(500);
  });

  it("is zero with no refunds", () => {
    expect(refundedPaise([])).toBe(0);
  });
});

describe("isPaymentEntitled", () => {
  it("keeps access with no refunds", () => {
    expect(isPaymentEntitled({ amountPaise: 1000, refunds: [] })).toBe(true);
  });

  it("keeps access on a partial refund", () => {
    expect(
      isPaymentEntitled({
        amountPaise: 1000,
        refunds: [{ amountPaise: 400, status: RefundStatus.SUCCEEDED }],
      }),
    ).toBe(true);
  });

  it("revokes access once refunds cover the full amount", () => {
    expect(
      isPaymentEntitled({
        amountPaise: 1000,
        refunds: [{ amountPaise: 1000, status: RefundStatus.SUCCEEDED }],
      }),
    ).toBe(false);
  });

  it("revokes access when a refund is still PENDING but covers the amount", () => {
    expect(
      isPaymentEntitled({
        amountPaise: 1000,
        refunds: [{ amountPaise: 1000, status: RefundStatus.PENDING }],
      }),
    ).toBe(false);
  });

  it("keeps access when the only refund covering the amount FAILED", () => {
    expect(
      isPaymentEntitled({
        amountPaise: 1000,
        refunds: [{ amountPaise: 1000, status: RefundStatus.FAILED }],
      }),
    ).toBe(true);
  });
});

describe("isFullyRefundedPurchase", () => {
  type Refund = {
    amountPaise: number;
    status: RefundStatus;
    metadata: { source: string } | null;
  };
  const cashRefund = (amountPaise: number, status: RefundStatus): Refund => ({
    amountPaise,
    status,
    metadata: null,
  });
  const cash = (refunds: Refund[]) => ({
    amountPaise: 1000,
    paymentIntent: "order_1",
    refunds,
  });
  /** A whole restoration writes source "free-credit"; an ops session return "free-credit-partial". */
  const creditReturn = (
    source: "free-credit" | "free-credit-partial",
    status: RefundStatus = RefundStatus.SUCCEEDED,
  ): Refund => ({ amountPaise: 0, status, metadata: { source } });
  const credit = (...refunds: Refund[]) => ({
    amountPaise: 0,
    paymentIntent: "free_1",
    refunds,
  });

  it("revokes a cash purchase refunded in full", () => {
    expect(
      isFullyRefundedPurchase([
        cash([cashRefund(1000, RefundStatus.SUCCEEDED)]),
      ]),
    ).toBe(true);
  });

  it("keeps a cash purchase refunded in part", () => {
    expect(
      isFullyRefundedPurchase([
        cash([cashRefund(400, RefundStatus.SUCCEEDED)]),
      ]),
    ).toBe(false);
  });

  it("revokes a cash purchase whose full refund is still PENDING", () => {
    expect(
      isFullyRefundedPurchase([cash([cashRefund(1000, RefundStatus.PENDING)])]),
    ).toBe(true);
  });

  it("revokes a credit-funded purchase once its credits are restored, not on a FAILED one", () => {
    expect(isFullyRefundedPurchase([credit(creditReturn("free-credit"))])).toBe(
      true,
    );
    expect(
      isFullyRefundedPurchase([
        credit(creditReturn("free-credit", RefundStatus.FAILED)),
      ]),
    ).toBe(false);
    expect(isFullyRefundedPurchase([credit()])).toBe(false);
  });

  it("keeps a credit-funded purchase after a partial session-credit return", () => {
    expect(
      isFullyRefundedPurchase([credit(creditReturn("free-credit-partial"))]),
    ).toBe(false);
    expect(
      isFullyRefundedPurchase([
        credit(
          creditReturn("free-credit-partial"),
          creditReturn("free-credit-partial"),
        ),
      ]),
    ).toBe(false);
  });

  it("revokes a credit-funded purchase whose credits came back whole after a partial return", () => {
    expect(
      isFullyRefundedPurchase([
        credit(
          creditReturn("free-credit-partial"),
          creditReturn("free-credit"),
        ),
      ]),
    ).toBe(true);
  });

  it("keeps a repurchase: one payment refunded in full, another still entitled", () => {
    expect(
      isFullyRefundedPurchase([
        cash([cashRefund(1000, RefundStatus.SUCCEEDED)]),
        cash([]),
      ]),
    ).toBe(false);
  });

  it("never revokes a free booking", () => {
    expect(isFullyRefundedPurchase([])).toBe(false);
    expect(
      isFullyRefundedPurchase([
        { amountPaise: 0, paymentIntent: "trial_free", refunds: [] },
      ]),
    ).toBe(false);
  });
});

describe("isPartialCreditReturn", () => {
  it("matches only a refund row whose metadata source is a partial credit return", () => {
    expect(isPartialCreditReturn({ source: "free-credit-partial" })).toBe(true);
    expect(isPartialCreditReturn({ source: "free-credit" })).toBe(false);
    expect(isPartialCreditReturn(null)).toBe(false);
    expect(isPartialCreditReturn("free-credit-partial")).toBe(false);
    expect(isPartialCreditReturn([{ source: "free-credit-partial" }])).toBe(
      false,
    );
  });
});
