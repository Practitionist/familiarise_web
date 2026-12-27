/**
 * A named time removes the whole picked session that holds it: contiguous
 * picks are cut into sessions from the run's first slot, as the grid counts them.
 */
import { expect, it } from "vitest";
import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";
import { withoutSessionsAt } from "@/lib/scheduling/intervalSelectionValidation";

const ATOM = 30 * 60 * 1000;
const NINE = Date.UTC(2030, 5, 12, 9, 0);

const pick = (startMs: number): CalendarInterval => ({
  startTime: new Date(startMs),
  endTime: new Date(startMs + ATOM),
  isAvailable: true,
  isBooked: false,
});
const startsOf = (slots: CalendarInterval[]) =>
  slots.map((slot) => (slot.startTime.getTime() - NINE) / ATOM);

// 09:00-10:00 and 10:00-11:00 back to back, and 14:00-15:00 on its own.
const selection = [0, 1, 2, 3, 10, 11].map((i) => pick(NINE + i * ATOM));

it("drops the session whose second half-hour is named and keeps the one right after it", () => {
  const left = withoutSessionsAt(selection, 2, [NINE + ATOM]);
  expect(startsOf(left)).toEqual([2, 3, 10, 11]);
});

it("drops each session a named time falls in", () => {
  const left = withoutSessionsAt(selection, 2, [NINE + ATOM, NINE + 2 * ATOM]);
  expect(startsOf(left)).toEqual([10, 11]);
});

it("keeps every pick when the named time is not picked", () => {
  const left = withoutSessionsAt(selection, 2, [NINE + 6 * ATOM]);
  expect(startsOf(left)).toEqual([0, 1, 2, 3, 10, 11]);
});

it("treats each half-hour as its own session when a session is one slot", () => {
  const left = withoutSessionsAt(selection, 1, [NINE + ATOM]);
  expect(startsOf(left)).toEqual([0, 2, 3, 10, 11]);
});
