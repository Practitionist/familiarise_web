/**
 * @vitest-environment node
 */

/**
 * The late-refund notice is staged before its refund is attempted, so it
 * promises the refund to both sides and never states it as made: ₹0 may have
 * gone back when it is read, if the gateway or a dispute holds the refund.
 */
import { expect, it } from "vitest";
import {
  droppedNoticeCopy,
  missedNoticeCopy,
  renewalLine,
} from "@/lib/booking/plan-session-notice-copy";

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

it.each([
  [
    { kind: "moved", startsAt: new Date("2027-02-08") } as const,
    "moves with it and now starts on 2027-02-08.",
  ],
  [
    { kind: "extended", endsAt: new Date("2027-03-08") } as const,
    "keeps the sessions already set and now ends later, on 2027-03-08.",
  ],
  [null, null],
])(
  "both sides read what a later plan end did to the renewal: %j",
  (shift, text) => {
    for (const side of ["learner", "host"] as const) {
      const line = renewalLine(side, shift, (at) =>
        at.toISOString().slice(0, 10),
      );
      const whose = side === "learner" ? "Your" : "The learner's";
      expect(line).toBe(text && `${whose} renewal of this plan ${text}`);
      const shared = {
        side,
        planTitle: "Weekly mentoring",
        sessionWhen: "Sat, 31 Jan 2026 · 3:30 PM IST",
      };
      const notices = [
        droppedNoticeCopy({
          ...shared,
          expertName: "Hannah",
          strike: null,
          renewalLine: line,
        }),
        missedNoticeCopy({
          ...shared,
          plan: {
            state: "reopened",
            newEndWhen: "8 February",
            renewalLine: line,
          },
        }),
      ];
      for (const { lines } of notices) {
        if (line) expect(lines).toContain(line);
        else expect(lines.join(" ")).not.toContain("renewal");
      }
    }
  },
);
