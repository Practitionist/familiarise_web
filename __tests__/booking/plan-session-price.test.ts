/**
 * @vitest-environment node
 */

/** The rounding remainder of a ₹6,000.03 plan of four goes with the last session whose money the plan's close kept. */
import { expect, it } from "vitest";

import { planSessionPaise } from "@/lib/booking/plan-session-price";

const CLOSED = new Date("2026-12-20T00:00:00Z");
const before = new Date("2026-12-19T00:00:00Z");
const after = new Date("2026-12-21T00:00:00Z");

const session = (day: number, over: object = {}) => ({
  id: `s${day}`,
  startsAt: new Date(Date.UTC(2026, 11, day)),
  completionStatus: "COMPLETED" as const,
  voidedAt: null,
  outcome: "HELD" as const,
  outcomeConfirmedAt: null,
  isTentative: false,
  deletedAt: null,
  ...over,
});
const absent = (outcomeConfirmedAt: Date | null) => ({
  completionStatus: "VOIDED",
  outcome: "HOST_ABSENT",
  voidedAt: before,
  outcomeConfirmedAt,
});

it.each([
  ["a session held", {}, 150_000],
  [
    "an absence confirmed before the close, which refunded it",
    absent(before),
    150_003,
  ],
  ["an absence confirmed after the close", absent(after), 150_000],
  ["an absence nobody confirmed yet", absent(null), 150_000],
  ["a session the cancel ended", { completionStatus: "CANCELLED" }, 150_003],
])("session 3 when session 4 is %s", (_label, fourth, paise) => {
  expect(
    planSessionPaise({
      amountPaise: 600_003,
      sessionsTotal: 4,
      sessionId: "s3",
      sessions: [session(1), session(2), session(3), session(4, fourth)],
      closedAt: CLOSED,
    }),
  ).toBe(paise);
});
