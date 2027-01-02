/** A class is measured by the session numbers its live paid seats bought; its plan only while it has none. */
import { expect, it } from "vitest";

import { classMayBeFinished } from "@/lib/booking/class-completion";
import { soldClassSizeOf } from "@/lib/booking/class-sold";

const seat = (sessionsSold: number[], status = "CONFIRMED") => ({
  role: "LEARNER",
  status,
  sessionsSold,
});

it("runs to the last number sold, a late joiner's own page included", () => {
  expect(soldClassSizeOf([seat([5, 6, 7, 8], "ATTENDED")], 4)).toBe(8);
  expect(soldClassSizeOf([seat([1, 2, 3, 4])], 8)).toBe(4);
});

it("runs as planned while the only seats are the host's or still at checkout", () => {
  const host = { ...seat([1, 2, 3]), role: "EXPERT" };
  expect(soldClassSizeOf([host, seat([1, 2], "HELD")], 6)).toBe(6);
});

it("the cohort's cheap answer never rules out a class whose sold sessions are all placed", () => {
  const may = (sold: number[][], planSessions: number, accountedRows: number) =>
    classMayBeFinished(
      {
        schedulingPeriodEndsAt: new Date("2027-03-01T00:00:00Z"),
        seats: sold.map((sessionsSold) => ({ sessionsSold })),
        planSessions,
        accountedRows,
      },
      new Date("2027-01-02T00:00:00Z"),
    );
  expect(may([[1, 2, 3, 4]], 8, 4)).toBe(true);
  expect(
    may(
      [
        [1, 2, 3, 4, 5, 6, 7, 8],
        [3, 4],
      ],
      4,
      4,
    ),
  ).toBe(false);
  expect(may([], 8, 4)).toBe(false);
});
