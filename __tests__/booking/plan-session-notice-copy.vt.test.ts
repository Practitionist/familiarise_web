/**
 * @vitest-environment node
 */

/**
 * The late-refund notice is staged before its refund is attempted, so it
 * promises the refund to both sides and never states it as made: ₹0 may have
 * gone back when it is read, if the gateway or a dispute holds the refund.
 */
import { expect, it } from "vitest";
import { missedNoticeCopy } from "@/lib/booking/plan-session-notice-copy";

it.each(["learner", "host"] as const)(
  "the late-refund notice to the %s promises the refund, never states it as made",
  (side) => {
    const text = missedNoticeCopy({
      side,
      planTitle: "Weekly mentoring",
      sessionWhen: "Sat, 31 Jan 2026 · 3:30 PM IST",
      plan: { state: "late-refund" },
    }).lines.join(" ");
    expect(text).toMatch(/we'll refund/);
    expect(text).not.toMatch(/is refunded|was refunded|has been refunded/);
  },
);
