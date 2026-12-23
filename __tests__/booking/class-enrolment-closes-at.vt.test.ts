import { describe, expect, it } from "vitest";
import {
  CLASS_QUOTE_SESSIONS_CHANGED_MESSAGE,
  CLASS_SESSION_STARTED_MESSAGE,
  classEnrolmentClosesAt,
  classEnrolmentFrom,
  classPriceChangedMessage,
  sessionsBoughtLabel,
  type EnrolmentSession,
} from "@/lib/booking/class-enrolment";

const HOUR = 3_600_000;
const t0 = Date.parse("2026-12-07T10:00:00+05:30");
const session = (
  ordinal: number,
  hours: number,
  completionStatus = "SCHEDULED",
): EnrolmentSession => ({
  ordinal,
  startsAt: new Date(t0 + hours * HOUR),
  completionStatus,
  hostCancelledAt: completionStatus === "CANCELLED" ? new Date(t0) : null,
  voidedAt: null,
  seatsSettledAt: null,
  outcome: null,
  outcomeConfirmedAt: null,
});

describe("classEnrolmentClosesAt", () => {
  it("is the start of the last session a learner may join before, the instant classEnrolmentFrom stops reading open", () => {
    const plan = {
      pricePaise: 800_000,
      N: 3,
      lateJoinUntilSession: 2,
      sessions: [session(1, 0), session(2, 24), session(3, 48)],
    };

    const closesAt = classEnrolmentClosesAt(plan);

    expect(closesAt).toEqual(new Date(t0 + 24 * HOUR));
    expect(
      classEnrolmentFrom({ ...plan, now: new Date(t0 + 24 * HOUR - 1) }).state,
    ).toBe("open");
    expect(
      classEnrolmentFrom({ ...plan, now: new Date(t0 + 24 * HOUR) }).state,
    ).toBe("closed");
  });

  it("does not close at a cancelled session whose make-up is still ahead", () => {
    const closesAt = classEnrolmentClosesAt({
      pricePaise: 800_000,
      N: 2,
      lateJoinUntilSession: 1,
      sessions: [session(1, 0, "CANCELLED"), session(1, 72), session(2, 24)],
    });

    expect(closesAt).toEqual(new Date(t0 + 24 * HOUR));
  });
});

describe("what a seat bought after a host-cancelled session is sold", () => {
  // Four sessions a day apart; session 1 held, the buyer joins before session 2.
  const now = new Date(t0 + HOUR * 2);
  const enrol = (sessions: EnrolmentSession[]) =>
    classEnrolmentFrom({
      pricePaise: 400_000,
      N: 4,
      lateJoinUntilSession: 4,
      sessions,
      now,
    });
  const lapsed = { ...session(3, 48, "CANCELLED"), seatsSettledAt: now };

  it.each([
    ["session 3 owed its make-up", [session(3, 48, "CANCELLED")], "open", 3],
    [
      "session 3 made up at its number",
      [session(3, 48, "CANCELLED"), session(3, 60)],
      "open",
      3,
    ],
    ["session 3 lapsed into refunds", [lapsed], "open", 2],
    ["session 3 never placed", [], "unscheduled", undefined],
  ])("%s", (_case, third, state, remaining) => {
    const enrolment = enrol([
      session(1, 0, "COMPLETED"),
      session(2, 24),
      ...third,
      session(4, 72),
    ]);
    expect(enrolment.state).toBe(state);
    expect("remaining" in enrolment ? enrolment.remaining : undefined).toBe(
      remaining,
    );
  });

  const voided = (confirmed: boolean): EnrolmentSession => ({
    ...session(1, 0, "VOIDED"),
    voidedAt: new Date(t0 + HOUR),
    outcome: "HOST_ABSENT",
    outcomeConfirmedAt: confirmed ? new Date(t0 + HOUR) : null,
  });

  it.each([
    ["held before the join", session(1, 0, "COMPLETED"), 3],
    ["cancelled and still owed its make-up", session(1, 0, "CANCELLED"), 4],
    [
      "cancelled and already refunded",
      { ...session(1, 0, "CANCELLED"), seatsSettledAt: now },
      3,
    ],
    ["voided, the verdict confirmed", voided(true), 4],
    ["voided, the verdict not yet confirmed", voided(false), 3],
  ])("session 1, before the join point, %s", (_case, first, remaining) => {
    const enrolment = enrol([
      first,
      session(2, 24),
      session(3, 48),
      session(4, 72),
    ]);
    expect(enrolment).toMatchObject({ state: "open", remaining });
  });

  it("keeps a batch open past its cut-off session's time while that session is owed: sessions begun, not times passed", () => {
    const enrolment = classEnrolmentFrom({
      pricePaise: 400_000,
      N: 4,
      lateJoinUntilSession: 2,
      sessions: [
        session(1, -24, "COMPLETED"),
        session(2, 0, "CANCELLED"),
        session(3, 24),
        session(4, 48),
      ],
      now,
    });
    expect(enrolment).toMatchObject({
      state: "open",
      nextOrdinal: 2,
      soldOrdinals: [2, 3, 4],
    });
  });

  it("sells nothing when every session left is a miss awaiting its make-up", () => {
    expect(
      enrol([
        session(1, 0, "COMPLETED"),
        session(2, 24, "CANCELLED"),
        session(3, 48, "CANCELLED"),
        session(4, 72, "CANCELLED"),
      ]).state,
    ).toBe("closed");
  });
});

it("labels the sessions a seat was sold: a run by its range, any other set by its numbers", () => {
  expect(sessionsBoughtLabel([2, 3, 4, 5, 6, 7, 8], 8)).toBe(
    "Sessions 2–8 of 8",
  );
  expect(sessionsBoughtLabel([3, 4, 6, 7, 8], 8)).toBe(
    "Sessions 3, 4 and 6–8 of 8",
  );
  expect(sessionsBoughtLabel([2, 4], 4)).toBe("Sessions 2 and 4 of 4");
  expect(sessionsBoughtLabel([4], 4)).toBe("Session 4 of 4");
});

describe("why checkout refuses a changed class price", () => {
  // Session 1 held two days ago; session 2, a day ago, was cancelled by the host; sessions 3 and 4 ahead.
  const now = new Date(t0);
  const rows = (
    settledMinutesAgo: number | null,
    startedMinutesAgo = 24 * 60,
  ) => [
    { startsAt: new Date(t0 - 48 * HOUR), seatsSettledAt: null },
    {
      startsAt: new Date(t0 - startedMinutesAgo * 60_000),
      seatsSettledAt:
        settledMinutesAgo === null
          ? null
          : new Date(t0 - settledMinutesAgo * 60_000),
    },
    { startsAt: new Date(t0 + 24 * HOUR), seatsSettledAt: null },
    { startsAt: new Date(t0 + 48 * HOUR), seatsSettledAt: null },
  ];

  it("says the quote's sessions changed when the latest change was session 2's settlement", () => {
    expect(classPriceChangedMessage(rows(5), now)).toBe(
      CLASS_QUOTE_SESSIONS_CHANGED_MESSAGE,
    );
  });

  it("says a session started when the latest change was a start", () => {
    expect(classPriceChangedMessage(rows(null, 1), now)).toBe(
      CLASS_SESSION_STARTED_MESSAGE,
    );
  });
});
