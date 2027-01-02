// @vitest-environment node
/** When a host may end a class early, what the end cancels, and which missed sessions its refund pays. */
import { describe, expect, it } from "vitest";

import {
  endEarlyState,
  type EndEarlySession,
} from "@/lib/booking/class-end-early-rules";

const HOUR = 3_600_000;
const NOW = new Date("2026-12-23T10:00:00.000Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

const session = (
  ordinal: number,
  hours: number,
  over: Partial<EndEarlySession> = {},
): EndEarlySession => ({
  id: `s${ordinal}`,
  ordinal,
  startsAt: at(hours),
  endsAt: at(hours + 1),
  isTentative: false,
  completionStatus: hours < 0 ? "COMPLETED" : "SCHEDULED",
  hostCancelledAt: null,
  voidedAt: null,
  outcome: null,
  outcomeAt: null,
  outcomeConfirmedAt: null,
  seatsSettledAt: null,
  ...over,
});
/** With `size` sessions in the plan and, unless `numbers` names them, no live paid seat. */
const state = (
  sessions: EndEarlySession[],
  size = 4,
  awaitsReview = false,
  numbers: number[] = [],
) =>
  endEarlyState(
    sessions,
    { numbers: new Set(numbers), size },
    NOW,
    awaitsReview,
  );
const HELD = session(1, -48);

describe("ending a class early", () => {
  it("cancels every session ahead, held or released, and counts the held numbers", () => {
    expect(
      state([
        HELD,
        session(2, 48),
        session(3, 72, { isTentative: true }),
        session(4, 24, { completionStatus: "RESCHEDULED" }),
      ]),
    ).toEqual({
      held: 1,
      sold: 4,
      aheadIds: ["s2", "s3", "s4"],
      missedIds: [],
      refusal: null,
    });
  });

  it("is possible with nothing placed ahead, while sold sessions never ran", () => {
    expect(state([HELD])).toMatchObject({ aheadIds: [], refusal: null });
  });

  it.each([
    ["no session was held", [session(1, 48)], /Cancel the class instead/],
    [
      "every sold session was held",
      [1, 2, 3, 4].map((n) => session(n, n - 100)),
      /nothing left to end/,
    ],
    [
      "one ended and has no verdict yet",
      [HELD, session(2, -2, { completionStatus: "SCHEDULED" })],
      /confirming what happened/,
    ],
    [
      "one is waiting for a confirmed verdict",
      [
        HELD,
        session(2, -24, {
          completionStatus: "VOIDED",
          voidedAt: at(-23),
          outcome: "HOST_ABSENT",
        }),
      ],
      /confirming what happened/,
    ],
  ])("is refused when %s", (_label, sessions, words) => {
    expect(state(sessions).refusal).toMatch(words);
  });

  it("goes by the numbers the seats bought, not by how many were held", () => {
    const heldOutOfOrder = [
      session(1, 48),
      session(2, 72),
      ...[3, 4].map((n) => session(n, n - 100)),
    ];
    expect(state(heldOutOfOrder, 2, false, [1, 2])).toMatchObject({
      held: 2,
      sold: 4,
      refusal: null,
    });
    expect(state(heldOutOfOrder, 4, false, [3, 4]).refusal).toMatch(
      /nothing left to end/,
    );
  });

  it("is refused while a session is parked for a person", () => {
    expect(state([HELD, session(2, 48)], 4, true).refusal).toMatch(
      /confirming what happened/,
    );
  });

  it("pays the missed sessions that nobody made up or paid, so the later job must not", () => {
    const cancelled = {
      completionStatus: "CANCELLED",
      hostCancelledAt: at(-30),
    } as const;
    expect(
      state([
        HELD,
        session(2, -40, cancelled),
        session(3, -40, { ...cancelled, seatsSettledAt: at(-1) }),
        session(4, -40, { ...cancelled, id: "missed-4" }),
        session(4, -20, { id: "make-up-4" }),
      ]).missedIds,
    ).toEqual(["s2"]);
  });
});
