// Invariant: a class session is named by its stored number, and the live row
// that shares a missed session's number is its make-up.

import { describe, expect, it } from "vitest";
import { buildSessionsFromAppointment } from "@/app/explore/programs/plans/schedule-utils";
import {
  storedSessionNumbers,
  makeUpOf,
  sessionNumberLabel,
} from "@/lib/appointments/stored-session-numbers";

const HOUR = 3_600_000;
const START = Date.parse("2030-03-04T10:00:00Z");

type Over = Partial<{
  completionStatus: string;
  hostCancelledAt: string | null;
  voidedAt: string | null;
  deletedAt: string | null;
}>;

const row = (id: string, ordinal: number, day: number, over: Over = {}) => ({
  id,
  ordinal,
  startsAt: new Date(START + day * 24 * HOUR).toISOString(),
  endsAt: new Date(START + day * 24 * HOUR + HOUR).toISOString(),
  completionStatus: "SCHEDULED",
  hostCancelledAt: null,
  voidedAt: null,
  deletedAt: null,
  ...over,
});

const first = row("first", 1, 0);
const cancelled = row("cancelled", 2, 2, {
  completionStatus: "CANCELLED",
  hostCancelledAt: "2030-03-01T00:00:00Z",
});
const makeUp = row("make-up", 2, 9);
const third = row("third", 3, 7);
const series = [first, cancelled, third, makeUp];

describe("storedSessionNumbers", () => {
  it("gives every row its stored number and marks only the make-up", () => {
    expect([...storedSessionNumbers(series)]).toEqual([
      ["first", { number: 1, makeUp: false }],
      ["cancelled", { number: 2, makeUp: false }],
      ["third", { number: 3, makeUp: false }],
      ["make-up", { number: 2, makeUp: true }],
    ]);
  });

  it("marks the row that makes up a voided session", () => {
    const voided = row("voided", 1, 0, {
      completionStatus: "VOIDED",
      voidedAt: "2030-03-05T00:00:00Z",
    });
    const numbers = storedSessionNumbers([voided, row("again", 1, 5)]);
    expect(numbers.get("again")).toEqual({ number: 1, makeUp: true });
    expect(numbers.get("voided")).toEqual({ number: 1, makeUp: false });
  });

  it("finds no make-up in a removed row or a second cancelled one", () => {
    const removed = row("removed", 2, 9, { deletedAt: "2030-03-02T00:00:00Z" });
    const dropped = row("dropped", 2, 9, { completionStatus: "CANCELLED" });
    expect(makeUpOf([cancelled, removed, dropped], cancelled)).toBeUndefined();
    expect(makeUpOf(series, cancelled)).toBe(makeUp);
  });
});

describe("sessionNumberLabel", () => {
  it("names a session and a make-up by the same number", () => {
    expect(sessionNumberLabel(2)).toBe("Session 2");
    expect(sessionNumberLabel(2, true)).toBe("Session 2 · make-up");
  });
});

describe("the public class page's session list", () => {
  it("numbers each listed session by its stored number and marks the make-up", () => {
    const sessions = buildSessionsFromAppointment({
      id: "appt-1",
      occurrences: series,
    });
    // The cancelled session is not listed; the make-up keeps its number.
    expect(
      sessions.map((s) => [
        s.sessionStart.toISOString(),
        s.sessionNumber,
        s.makeUp,
      ]),
    ).toEqual([
      [first.startsAt, 1, false],
      [third.startsAt, 3, false],
      [makeUp.startsAt, 2, true],
    ]);
  });
});
