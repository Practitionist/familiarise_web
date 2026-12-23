/**
 * A cancel quote that money already returned on the payment lowered names no percentage and says why;
 * the percentage stays wherever it is what the refund comes to.
 */
import { describe, expect, it } from "vitest";
import { refundRailLine } from "@/lib/appointments/payment-display";
import {
  quoteBookingRefund,
  type BookingRefundQuoteInput,
} from "@/lib/payments/operations/cancellation-policy";

const BASE: BookingRefundQuoteInput = {
  policy: null,
  hoursUntilNextSession: 72,
  slotsTotal: 4,
  sessionsRemaining: 2,
  isSubscription: true,
  isConsultantInitiated: false,
  isFreeCreditFunded: false,
  grossPaise: 600_000,
  refundablePaise: 600_000,
  sessionsTotal: 4,
  sessionsRefunded: 0,
  sessionsCompleted: 2,
};
const ONE_TO_ONE = {
  isSubscription: false,
  sessionsTotal: null,
  slotsTotal: 1,
  sessionsRemaining: 1,
  sessionsCompleted: 0,
};
const RETURNED = "after taking off what was already returned on this payment";

function shown(over: Partial<BookingRefundQuoteInput>) {
  const quote = quoteBookingRefund({ ...BASE, ...over });
  return {
    lessReturned: quote.lessReturned,
    line: refundRailLine("GATEWAY", {
      estimatedRefundPaise: quote.refundPaise,
      currency: "INR",
      refundPct: quote.refundPct,
      prorated: quote.prorated,
      lessReturned: quote.lessReturned,
    }),
  };
}

it.each<[string, Partial<BookingRefundQuoteInput>, string]>([
  [
    "a part of what was owed",
    { alreadyRefundedPaise: 50_000, refundablePaise: 550_000 },
    "₹2,500.00",
  ],
  [
    "goodwill that left less than owed",
    { refundablePaise: 200_000 },
    "₹2,000.00",
  ],
  [
    "a session taken off the plan",
    {
      sessionsCompleted: 0,
      sessionsRefunded: 1,
      alreadyRefundedPaise: 80_000,
      refundablePaise: 370_000,
    },
    "₹3,700.00",
  ],
  [
    "a consultation refunded in part",
    { ...ONE_TO_ONE, refundablePaise: 400_000 },
    "₹4,000.00",
  ],
])("says %s was taken off, with no percentage", (_, over, amount) => {
  const { lessReturned, line } = shown(over);
  expect(lessReturned).toBe(true);
  expect(line).toContain(`~${amount} ${RETURNED}.`);
  expect(line).not.toContain("%");
});

it("says nothing more is due when what was returned covers it", () => {
  expect(
    shown({ alreadyRefundedPaise: 300_000, refundablePaise: 300_000 }).line,
  ).toMatch(/^Nothing more is refunded: what was already returned/);
});

describe("the percentage stays when it is what the refund comes to", () => {
  it.each<[string, Partial<BookingRefundQuoteInput>, string]>([
    [
      "an untouched plan",
      {},
      "~₹3,000.00 (100% of the price of the sessions not held yet)",
    ],
    [
      "goodwill that left enough",
      { refundablePaise: 400_000 },
      "~₹3,000.00 (100% of the price of the sessions not held yet)",
    ],
    [
      "a late cancel after a refund that left enough",
      { ...ONE_TO_ONE, hoursUntilNextSession: 10, refundablePaise: 400_000 },
      "~₹3,000.00 (50%)",
    ],
  ])("%s", (_, over, terms) => {
    const { lessReturned, line } = shown(over);
    expect(lessReturned).toBe(false);
    expect(line).toContain(terms);
  });

  it("a notice that returns nothing is the policy's answer, not the earlier refund's", () => {
    expect(
      shown({
        ...ONE_TO_ONE,
        hoursUntilNextSession: 1,
        refundablePaise: 400_000,
      }).line,
    ).toMatch(/^No refund at this notice/);
  });
});
