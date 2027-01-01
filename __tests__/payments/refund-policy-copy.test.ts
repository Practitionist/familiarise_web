/**
 * @vitest-environment node
 */

/**
 * The public refund policy is worded from the engine's constants, so the page
 * cannot promise a tier, window or allowance the quote does not apply.
 */
import { describe, expect, it } from "vitest";
import { MAX_LEARNER_RESCHEDULES } from "@/lib/booking/reschedule-caps";
import {
  CLASS_LEAVE_RULE,
  classLeaveRule,
  EVENT_REFUND_WINDOW_HOURS_DEFAULT,
  EVENT_REFUND_WINDOW_HOURS_MAX,
  PLATFORM_DEFAULT_TIERS,
  tiersFromBps,
} from "@/lib/payments/operations/cancellation-policy";
import { PLATFORM_DEFAULT_TIER_ROWS } from "@/lib/payments/operations/cancellation-policy-store";
import {
  REFUND_POLICY_COPY,
  REFUND_TIMING_BY_RAIL,
  tierLines,
} from "@/lib/payments/operations/refund-policy-copy";

describe("refund policy copy", () => {
  it("states one line per platform tier, with the engine's thresholds and percentages", () => {
    expect(REFUND_POLICY_COPY.consultationTiers).toEqual([
      "24 hours or more before the session: full refund",
      "2 hours or more before the session: 50% refund",
      "Less than 2 hours before the session: no refund",
    ]);
    expect(REFUND_POLICY_COPY.consultationTiers).toHaveLength(
      PLATFORM_DEFAULT_TIERS.length,
    );
  });

  it("follows any ladder it is given", () => {
    expect(
      tierLines([
        { hoursBefore: 0, refundPct: 10 },
        { hoursBefore: 72, refundPct: 80 },
      ]),
    ).toEqual([
      "72 hours or more before the session: 80% refund",
      "Less than 72 hours before the session: 10% refund",
    ]);
  });

  it("names the event window and reschedule allowance the engine enforces", () => {
    expect(REFUND_POLICY_COPY.eventWindow).toContain(
      `${EVENT_REFUND_WINDOW_HOURS_DEFAULT} hours`,
    );
    expect(REFUND_POLICY_COPY.eventWindow).toContain(
      `${EVENT_REFUND_WINDOW_HOURS_MAX} hours`,
    );
    expect(REFUND_POLICY_COPY.reschedules).toContain(
      `${MAX_LEARNER_RESCHEDULES} times`,
    );
  });

  it("states the one class leave ladder, from the platform tiers", () => {
    expect(PLATFORM_DEFAULT_TIERS).toEqual([
      { hoursBefore: 24, refundPct: 100 },
      { hoursBefore: 2, refundPct: 50 },
      { hoursBefore: 0, refundPct: 0 },
    ]);
    // The row a seat is stamped with says what the pages say.
    expect(tiersFromBps(PLATFORM_DEFAULT_TIER_ROWS)).toEqual(
      PLATFORM_DEFAULT_TIERS,
    );
    expect(CLASS_LEAVE_RULE).toBe(
      "Leave any time: each remaining session is refunded in full with 24 hours' notice, half from 2 to 24 hours, and not within 2 hours.",
    );
    expect(REFUND_POLICY_COPY.classLeave.startsWith(CLASS_LEAVE_RULE)).toBe(
      true,
    );
  });

  it("words any class ladder in the same sentence as the platform one", () => {
    expect(classLeaveRule(PLATFORM_DEFAULT_TIERS)).toBe(CLASS_LEAVE_RULE);
    expect(
      classLeaveRule([
        { hoursBefore: 0, refundPct: 0 },
        { hoursBefore: 12, refundPct: 25 },
        { hoursBefore: 72, refundPct: 100 },
      ]),
    ).toBe(
      "Leave any time: each remaining session is refunded in full with 72 hours' notice, 25% from 12 to 72 hours, and not within 12 hours.",
    );
    expect(
      classLeaveRule([
        { hoursBefore: 1, refundPct: 100 },
        { hoursBefore: 0, refundPct: 50 },
      ]),
    ).toBe(
      "Leave any time: each remaining session is refunded in full with 1 hour's notice and half within 1 hour.",
    );
    expect(classLeaveRule([{ hoursBefore: 0, refundPct: 100 }])).toBe(
      "Leave any time: each remaining session is refunded in full.",
    );
    expect(classLeaveRule([{ hoursBefore: 0, refundPct: 0 }])).toBe(
      "Leave any time: remaining sessions are not refunded.",
    );
  });

  it("says a later change never reaches a class seat already booked", () => {
    expect(REFUND_POLICY_COPY.classLeave).toContain(
      "the ones shown when you booked still apply to your seat",
    );
  });

  it("says a mentorship cancelled by the expert or our team refunds the sessions not yet held, never the held ones", () => {
    expect(REFUND_POLICY_COPY.mentorshipExpertCancel).toContain(
      "every session not yet held is refunded in full",
    );
    expect(REFUND_POLICY_COPY.mentorshipExpertCancel).toContain(
      "Sessions already held are not refunded",
    );
  });

  it("words refund timing by rail, never promising card timing for credits or org funds", () => {
    expect(REFUND_TIMING_BY_RAIL.GATEWAY).toMatch(/5–7 working days/);
    expect(REFUND_TIMING_BY_RAIL.CREDITS).not.toMatch(/working days/);
    expect(REFUND_TIMING_BY_RAIL.INTERNAL).toMatch(/organisation/);
  });
});
