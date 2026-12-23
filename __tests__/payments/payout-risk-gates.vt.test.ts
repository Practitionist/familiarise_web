/**
 * @vitest-environment node
 */

/**
 * The risk gates on a minted expert payout: each gate, its edge, the order they
 * are recorded in, and limit ₹0 holding everything; and the cap per payout
 * choosing whole earnings, oldest first.
 */
import { describe, expect, it } from "vitest";
import {
  earningsWithinPayoutCap,
  payoutHoldGates,
  type PayoutGateFacts,
} from "../../lib/payments/payouts/payout-risk-gates";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-14T04:30:00.000Z");
const rupees = (r: number) => r * 100;

/** An expert with one completed ₹2,000 payout, an unchanged account and the ₹2,500 limit. */
const facts = (over: Partial<PayoutGateFacts> = {}): PayoutGateFacts => ({
  amountPaise: rupees(1_000),
  autoApproveLimitPaise: rupees(2_500),
  completedPayouts: 1,
  largestCompletedPaise: rupees(2_000),
  accountChangedAtMs: null,
  mintedAt: NOW,
  overPayoutCap: false,
  ...over,
});

describe("payoutHoldGates", () => {
  it.each([
    ["no gate holds a ₹1,000 payout after a completed ₹2,000", facts(), []],
    [
      "a first payout of ₹1,800 is FIRST_PAYOUT",
      facts({
        amountPaise: rupees(1_800),
        completedPayouts: 0,
        largestCompletedPaise: null,
      }),
      ["FIRST_PAYOUT"],
    ],
    [
      "details changed 3 days ago hold a ₹1,200 payout",
      facts({
        amountPaise: rupees(1_200),
        accountChangedAtMs: NOW.getTime() - 3 * DAY,
      }),
      ["ACCOUNT_CHANGED"],
    ],
    [
      "details changed 8 days ago hold nothing",
      facts({
        amountPaise: rupees(1_200),
        accountChangedAtMs: NOW.getTime() - 8 * DAY,
      }),
      [],
    ],
    [
      "₹2,600 is above a ₹2,500 limit",
      facts({ amountPaise: rupees(2_600) }),
      ["ABOVE_AUTO_LIMIT"],
    ],
    [
      "₹2,500 equals the limit and goes",
      facts({ amountPaise: rupees(2_500) }),
      [],
    ],
    [
      "limit ₹0 holds the smallest payout",
      facts({ amountPaise: rupees(250), autoApproveLimitPaise: 0 }),
      ["ABOVE_AUTO_LIMIT"],
    ],
    [
      "₹6,500 after a largest ₹2,000 under a ₹10,000 limit is three times the largest",
      facts({
        amountPaise: rupees(6_500),
        autoApproveLimitPaise: rupees(10_000),
      }),
      ["THREE_TIMES_LARGEST"],
    ],
    [
      "₹6,000 is exactly three times ₹2,000 and goes",
      facts({
        amountPaise: rupees(6_000),
        autoApproveLimitPaise: rupees(10_000),
      }),
      [],
    ],
    [
      "₹2,000 after a largest ₹500 is under the limit but four times the largest",
      facts({
        amountPaise: rupees(2_000),
        largestCompletedPaise: rupees(500),
      }),
      ["THREE_TIMES_LARGEST"],
    ],
    [
      "a single earning above the cap per payout",
      facts({ amountPaise: rupees(8_000), overPayoutCap: true }),
      ["ABOVE_AUTO_LIMIT", "THREE_TIMES_LARGEST", "ABOVE_PAYOUT_CAP"],
    ],
    [
      "a first ₹6,000 payout records every gate in the fixed order",
      facts({
        amountPaise: rupees(6_000),
        completedPayouts: 0,
        largestCompletedPaise: null,
        accountChangedAtMs: NOW.getTime() - 3 * DAY,
        overPayoutCap: true,
      }),
      [
        "FIRST_PAYOUT",
        "ACCOUNT_CHANGED",
        "ABOVE_AUTO_LIMIT",
        "ABOVE_PAYOUT_CAP",
      ],
    ],
  ])("%s", (_name, input, expected) => {
    expect(payoutHoldGates(input)).toEqual(expected);
  });
});

describe("earningsWithinPayoutCap", () => {
  const earnings = (...amounts: number[]) =>
    amounts.map((r, i) => ({ id: `e${i}`, netPaise: rupees(r) }));
  const ids = (out: { chosen: Array<{ id: string }> }) =>
    out.chosen.map((e) => e.id);

  it("cap ₹5,000 takes ₹3,000 and ₹1,500 and leaves the ₹1,000", () => {
    const out = earningsWithinPayoutCap(
      earnings(3_000, 1_500, 1_000),
      rupees(5_000),
    );
    expect(ids(out)).toEqual(["e0", "e1"]);
    expect(out).toMatchObject({
      amountPaise: rupees(4_500),
      overPayoutCap: false,
    });
  });

  it("a single ₹8,000 earning over a ₹5,000 cap is taken alone and is over the cap", () => {
    const out = earningsWithinPayoutCap(earnings(8_000, 1_000), rupees(5_000));
    expect(ids(out)).toEqual(["e0"]);
    expect(out).toMatchObject({
      amountPaise: rupees(8_000),
      overPayoutCap: true,
    });
  });

  it("a ₹100 earning before a ₹4,950 one under a ₹5,000 cap takes both, over the cap", () => {
    const out = earningsWithinPayoutCap(
      earnings(100, 4_950, 300),
      rupees(5_000),
    );
    expect(ids(out)).toEqual(["e0", "e1"]);
    expect(out).toMatchObject({
      amountPaise: rupees(5_050),
      overPayoutCap: true,
    });
  });

  it("no cap takes every earning", () => {
    const out = earningsWithinPayoutCap(earnings(8_000, 9_000), null);
    expect(out).toMatchObject({
      amountPaise: rupees(17_000),
      overPayoutCap: false,
    });
  });
});
