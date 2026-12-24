/** What the plan-week rail says of each week of a sold mentorship. */
import { describe, expect, it } from "vitest";
import { weeksPlanEndOf } from "@/lib/booking/entitlement";
import { planWeeks } from "@/lib/booking/plan-weeks";

const ZONE = "Asia/Kolkata";
/** Mon 3 Mar 2031 in Kolkata. */
const START = new Date("2031-03-03T04:30:00.000Z");
const at = (week: number, day = 0) =>
  new Date(START.getTime() + (week * 7 + day) * 86_400_000);
const session = (week: number, day = 0, completionStatus = "SCHEDULED") => ({
  startsAt: at(week, day),
  endsAt: new Date(at(week, day).getTime() + 3_600_000),
  completionStatus,
  isTentative: completionStatus === "RESCHEDULED",
});
const weeks = (
  occurrences: ReturnType<typeof session>[],
  { now = at(0), sessionsTotal = 8, sessionsRefunded = 0 } = {},
) =>
  planWeeks({
    sessionsPerWeek: 2,
    durationInMonths: 1,
    sessionsTotal,
    sessionsRefunded,
    occurrences,
    schedulingPeriodStartsAt: START,
    schedulingTimezone: ZONE,
    planEndsAt: weeksPlanEndOf(START, 4, ZONE),
    now,
  });
const says = (list: ReturnType<typeof weeks>) =>
  list.map((week) => `${week.state}: ${week.note}`);

describe("planWeeks", () => {
  it("opens one week and leaves the rest for later", () => {
    const list = weeks([session(0)]);
    expect(says(list)).toEqual([
      "open: 1 of 2 placed",
      "later: Opens later",
      "later: Opens later",
      "later: Opens later",
    ]);
    // Whole days in the plan's own zone, last day included.
    expect(list[1]).toMatchObject({
      number: 2,
      startsAt: new Date("2031-03-09T18:30:00.000Z"),
      lastInstant: new Date("2031-03-16T18:29:59.999Z"),
    });
  });

  it("opens the next week once this one is full", () => {
    expect(says(weeks([session(0), session(0, 2)])).slice(0, 3)).toEqual([
      "filled: 2 placed",
      "open: 0 of 2 placed",
      "later: Opens later",
    ]);
  });

  it("asks for attention where a past week left a session no later week can hold", () => {
    const list = weeks([session(0, 0, "COMPLETED")], { now: at(1) });
    expect(says(list).slice(0, 2)).toEqual([
      "attention: 1 not placed",
      "open: 0 of 2 placed",
    ]);
  });

  it("does not ask for a session that was refunded", () => {
    const list = weeks([session(0, 0, "COMPLETED")], {
      now: at(1),
      sessionsRefunded: 1,
    });
    expect(says(list)[0]).toBe("closed: 1 placed");
  });

  it("asks for a new time where a session was released, and holds the open week back", () => {
    const list = weeks([
      session(0),
      session(0, 2),
      session(1, 0, "RESCHEDULED"),
      session(1, 2),
    ]);
    expect(says(list).slice(0, 3)).toEqual([
      "filled: 2 placed",
      "attention: 1 needs a new time",
      "later: Opens later",
    ]);
    const elsewhere = weeks([session(0), session(1, 0, "RESCHEDULED")]);
    expect(says(elsewhere).slice(0, 2)).toEqual([
      "later: After the new time",
      "attention: 1 needs a new time",
    ]);
  });

  it("has nothing to place once the sold sessions run out before the weeks do", () => {
    const list = weeks([session(0), session(0, 2)], { sessionsTotal: 4 });
    expect(says(list).slice(1)).toEqual([
      "open: 0 of 2 placed",
      "closed: Nothing to place",
      "closed: Nothing to place",
    ]);
  });

  it("asks for every unplaced week once the plan has ended", () => {
    expect(says(weeks([], { now: at(5) }))).toEqual(
      Array(4).fill("attention: 2 not placed"),
    );
  });
});
