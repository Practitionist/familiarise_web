/**
 * @vitest-environment node
 */

/**
 * A plan that closed counting a missed session as held refunds that session's
 * share once (₹1,500 of a ₹6,000 plan of 4), less what a refund naming the
 * session has paid, and never more than the payment still holds. A refund by
 * name still in flight has paid nothing yet.
 */
import { expect, it, vi } from "vitest";
vi.mock("@/lib/payments/operations/refund-owed", () => ({
  stampOwedOrHeld: vi.fn(),
}));
vi.mock("@/lib/payments/operations/credit-plan-return", () => ({
  creditStillUsedPaise: vi.fn(),
}));
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEvent: vi.fn(),
}));

import { lateNoShowRefundPaise } from "@/lib/booking/plan-late-no-show-refund";

const OCC = "occ-4";
const refund = (
  amountPaise: number,
  dedupeKey: string,
  status = "SUCCEEDED",
) => ({
  amountPaise,
  dedupeKey,
  status,
});
const payment = (
  refunds: ReturnType<typeof refund>[] = [],
  disputes: {
    amountPaise: number;
    status: string;
    deductedAmountPaise: number | null;
  }[] = [],
) => ({ amountPaise: 600_000, refunds, disputes });

it.each([
  ["nothing returned yet", payment(), 150_000],
  [
    "plan end already refunded an unplaced session under its own key",
    payment([refund(150_000, "plan-end:sub-1:pay:pay-1")]),
    150_000,
  ],
  [
    "the session already refunded by name",
    payment([refund(150_000, `occ:${OCC}:pay:pay-1`)]),
    0,
  ],
  [
    "a refund by name that failed",
    payment([refund(150_000, `occ:${OCC}:pay:pay-1`, "FAILED")]),
    150_000,
  ],
  [
    "a refund by name still in flight",
    payment([refund(150_000, `occ:${OCC}:pay:pay-1`, "PENDING")]),
    150_000,
  ],
  [
    "this ruling's own refund already made",
    payment([refund(150_000, `expert-absent:${OCC}:pay:pay-1`)]),
    0,
  ],
  [
    "a dispute lost in full",
    payment(
      [],
      [{ amountPaise: 600_000, status: "LOST", deductedAmountPaise: 600_000 }],
    ),
    0,
  ],
  [
    "only ₹1,000 left on the payment",
    payment([refund(500_000, "cancel:sub-1:pay:pay-1")]),
    100_000,
  ],
])("%s: owes %d paise", (_label, row, owed) => {
  expect(lateNoShowRefundPaise(row, OCC, 150_000)).toBe(owed);
});
