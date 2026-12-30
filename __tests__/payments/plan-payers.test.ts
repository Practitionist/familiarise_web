// @vitest-environment node
/** Pricing a plan by its sessions changes nothing for a booking one payer paid, and splits the same price for one more did. */
import { describe, expect, it } from "vitest";

import {
  refundDetailLines,
  refundRailLine,
} from "@/lib/appointments/payment-display";
import {
  type BookingRefundQuoteInput,
  quoteBookingRefund,
} from "@/lib/payments/operations/cancellation-policy";
import { undeliveredDuePaise } from "@/lib/payments/operations/goodwill-cost";
import {
  type ExtraCharge,
  payersShare,
  returnedShares,
} from "@/lib/payments/operations/plan-payers";

/** The same sequence on every run. */
function numbers(seed: number) {
  let state = seed;
  return (from: number, to: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return from + (state % (to - from + 1));
  };
}
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

/** A plan of up to 40 sessions, some held, the rest unplaced or placed at any notice, on any three-rung ladder. */
function anyPlan(pick: ReturnType<typeof numbers>): BookingRefundQuoteInput & {
  sessionsTotal: number;
  sessionsCompleted: number;
} {
  const total = pick(1, 40);
  const completed = pick(0, total);
  const grossPaise = pick(0, 3_000_000);
  const placed = pick(0, total - completed);
  return {
    policy: {
      policyId: null,
      source: "PLATFORM",
      version: 1,
      tiers: [
        { hoursBefore: 24, refundPct: pick(50, 100) },
        { hoursBefore: 2, refundPct: pick(0, 50) },
        { hoursBefore: 0, refundPct: 0 },
      ],
      expertInitiatedPct: 100,
    },
    hoursUntilNextSession: 1,
    slotsTotal: total,
    sessionsRemaining: placed,
    isMentorship: true,
    isExpertInitiated: pick(0, 1) === 1,
    isFreeCreditFunded: false,
    grossPaise,
    refundablePaise: grossPaise,
    sessionsTotal: total,
    sessionsRefunded: 0,
    sessionsCompleted: completed,
    scheduledStarts: Array.from({ length: placed }, () => {
      const at = NOW + pick(1, 60) * HOUR;
      return { startsAt: at, noticeAt: at };
    }),
    nowMs: NOW,
  };
}

/** The price of the sessions at each rung, floored once a rung: what a cancel gives back of the whole price. */
function ladderPaise(plan: ReturnType<typeof anyPlan>): number {
  const { tiers, expertInitiatedPct } = plan.policy!;
  const pctOf = (hours: number) =>
    plan.isExpertInitiated
      ? expertInitiatedPct
      : tiers.find((t) => hours >= t.hoursBefore)!.refundPct;
  const perPct = new Map<number, number>();
  const count = (pct: number, n: number) =>
    perPct.set(pct, (perPct.get(pct) ?? 0) + n);
  const starts = plan.scheduledStarts!;
  count(
    pctOf(Infinity),
    plan.sessionsTotal - plan.sessionsCompleted - starts.length,
  );
  for (const s of starts) count(pctOf((s.noticeAt - NOW) / HOUR), 1);
  return [...perPct].reduce(
    (sum, [pct, n]) =>
      sum +
      Math.floor((plan.grossPaise * n * pct) / (plan.sessionsTotal * 100)),
    0,
  );
}

describe("a plan one payer paid", () => {
  it("gives back the price of its sessions at their rungs, to the paisa, at any price and count", () => {
    const pick = numbers(11);
    for (let n = 0; n < 20_000; n += 1) {
      const plan = anyPlan(pick);
      const quote = quoteBookingRefund(plan);
      expect(quote.refundPaise).toBe(ladderPaise(plan));
      expect(quote.member).toEqual({ refundPaise: 0, cancelledPaise: 0 });
    }
  });

  it("owes the floored share of the sessions not held at its end, less what went back", () => {
    const pick = numbers(12);
    for (let n = 0; n < 20_000; n += 1) {
      const amountPaise = pick(0, 3_000_000);
      const total = pick(1, 40);
      const unused = pick(0, total);
      const back = pick(0, amountPaise);
      const payment = {
        amountPaise,
        goodwillCoveredPaise: 0,
        refunds: [{ amountPaise: back, status: "SUCCEEDED", purpose: null }],
        disputes: [],
      };
      expect(undeliveredDuePaise(payment, unused, total)).toBe(
        Math.max(0, Math.floor((amountPaise * unused) / total) - back),
      );
    }
  });
});

describe("a plan its member paid the extra sessions of", () => {
  /** One charge for `extras` sessions of `price` before GST, with a 10 % surcharge and the GST on it, paid by card. */
  const paidByMember = (extras: number, price: number): ExtraCharge => {
    const base = extras * price;
    const surcharge = Math.floor(base / 10);
    const tax = Math.floor((surcharge * 18) / 100);
    return {
      slots: Array.from({ length: extras }, () => price),
      returnedPaise: 0,
      offBooking: { returned: 0, left: [base] },
      onTop: { returned: 0, left: [] },
      memberPaid: {
        returned: 0,
        left: [base, surcharge, tax],
        refundablePaise: base + surcharge + tax,
      },
      memberUnpaid: null,
    };
  };

  it("splits the same price between the two: together they get back what one payer would, and the member never more than they paid", () => {
    const pick = numbers(13);
    for (let n = 0; n < 5_000; n += 1) {
      const plan = anyPlan(pick);
      const counted = plan.sessionsTotal;
      const extras = pick(1, counted);
      const price = Math.floor(plan.grossPaise / counted / 1.18);
      if (price < 100) continue;
      const charge = paidByMember(extras, price);
      const salePaise = plan.grossPaise;
      const own = salePaise - extras * price;
      const quote = quoteBookingRefund({
        ...plan,
        grossPaise: own,
        refundablePaise: own,
        payers: {
          salePaise,
          unheld: counted - plan.sessionsCompleted,
          owedInFull: 0,
          charges: [charge],
        },
      });
      const charged = charge.memberPaid!.refundablePaise;
      const ofBase = (quote.member.refundPaise * extras * price) / charged;
      expect(quote.member.refundPaise).toBeLessThanOrEqual(charged);
      expect(quote.refundPaise).toBeGreaterThanOrEqual(0);
      // Each part floors on its own, so the two are a few paise short at most.
      expect(
        Math.abs(quote.refundPaise + ofBase - ladderPaise(plan)),
      ).toBeLessThanOrEqual(counted + 5);
    }
  });

  it("a part that went back before is not given again, and answers for its sessions first", () => {
    const charge = paidByMember(2, 300_000);
    const half = {
      ...charge,
      returnedPaise: 300_000,
      offBooking: { returned: 300_000, left: [300_000] },
      memberPaid: {
        returned: 335_400,
        left: [300_000, 30_000, 5_400],
        refundablePaise: 335_400,
      },
    };
    expect(payersShare([half], returnedShares(1, []))).toMatchObject({
      adjustPaise: -300_000,
      settledPaise: -300_000,
      memberPaise: 0,
    });
    expect(payersShare([half], returnedShares(2, []))).toMatchObject({
      adjustPaise: -600_000,
      memberPaise: 335_400,
    });
  });
});

it("the dialog names each payer's part, to the learner and to anyone else", () => {
  const quote = {
    estimatedRefundPaise: 54_000,
    currency: "INR",
    refundPct: 100,
    prorated: false,
    memberRefundPaise: 335_400,
  };
  const toLearner = refundRailLine("INTERNAL", quote);
  expect(toLearner).toContain(
    "₹3,354.00 you paid for a session past your programme's limit goes back to your card.",
  );
  expect(toLearner).not.toContain("nothing was charged to you");
  // Earlier refunds may leave the organisation nothing more, and the member's part still goes back.
  for (const lessEarlierRefunds of [true, false]) {
    const line = refundRailLine("INTERNAL", {
      ...quote,
      estimatedRefundPaise: 0,
      lessEarlierRefunds,
    });
    expect(line).toMatch(/^Nothing (more )?goes back to your organisation/);
    expect(line).toContain("₹3,354.00 you paid");
    expect(line).not.toContain("Nothing more can be refunded");
  }
  expect(
    refundDetailLines({ currency: "INR", memberCancelledPaise: 335_400 }),
  ).toBe(
    " The learner no longer has to pay ₹3,354.00 for a session past their programme's limit.",
  );
});
