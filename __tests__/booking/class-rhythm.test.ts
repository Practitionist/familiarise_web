/** The weekly times a class promises, read from its sessions in its own zone. */
import { describe, expect, it } from "vitest";

import {
  fromPromisedTimes,
  outsidePromisedDays,
  promiseOf,
  promiseOfMovedSeries,
  toPromisedTimes,
} from "@/lib/booking/class-rhythm";

const ZONE = "Asia/Kolkata";
/** 6 pm in India on a day of January 2027; the 4th is a Monday. */
const at = (day: number, hour = 18) =>
  new Date(Date.UTC(2027, 0, day, hour - 6, 30));
const MONDAY = { weekday: 1, startMinutes: 18 * 60 };
const mondays = [4, 11, 18, 25].map((day) => at(day));
const promise = (starts: Date[], perWeek = 1, stored: number[] = []) =>
  fromPromisedTimes(
    promiseOf({ starts, zone: ZONE, perWeek, sessionMinutes: 60, stored }),
  );

describe("what a class promises", () => {
  it("is its weekday and usual time, on the class's own clock", () => {
    expect(promise([...mondays.slice(1), at(4, 20)])).toEqual([MONDAY]);
    // Half past midnight on Tuesday in India is still Monday in UTC.
    const late = new Date("2027-01-04T19:00:00.000Z");
    expect(promise([late])).toEqual([{ weekday: 2, startMinutes: 30 }]);
  });

  it("has both hours of a day it meets twice on, not two hours of one session", () => {
    const twice = mondays.flatMap((_, i) => [at(4 + 7 * i, 10), at(4 + 7 * i)]);
    expect(promise(twice, 2)).toEqual([
      { weekday: 1, startMinutes: 10 * 60 },
      MONDAY,
    ]);
    const halfHourLate = new Date(at(25).getTime() + 30 * 60_000);
    expect(promise([...mondays.slice(0, 3), halfHourLate], 2)).toEqual([
      MONDAY,
    ]);
  });

  it("keeps every weekday its page names, also beside a day it meets twice on", () => {
    const twice = mondays.flatMap((_, i) => [at(4 + 7 * i, 10), at(4 + 7 * i)]);
    const withThursday = [...twice.slice(0, -1), at(28)];
    expect(promise(withThursday, 2).map((row) => row.weekday)).toEqual([1, 4]);
  });

  it("is nothing when its days vary, as its page says", () => {
    expect(promise([at(4), at(12), at(20)])).toEqual([]);
  });

  it("stays when one date of it was moved, and ends when most were", () => {
    const stored = toPromisedTimes([MONDAY]);
    expect(promise([...mondays.slice(1), at(5)], 1, stored)).toEqual([MONDAY]);
    expect(promise([at(4), at(12), at(20), at(28)], 1, stored)).toEqual([]);
  });
});

describe("what a whole-series move leaves promised", () => {
  const moved = (starts: Date[], perWeek = 1) =>
    fromPromisedTimes(
      promiseOfMovedSeries({
        starts,
        zone: ZONE,
        perWeek,
        sessionMinutes: 60,
      }),
    );
  const TUESDAY = { ...MONDAY, weekday: 2 };

  it("is the day most of its sessions are on, and nothing when no day holds more than half", () => {
    expect(moved([at(5), at(12), at(20), at(26)])).toEqual([TUESDAY]);
    expect(moved([at(5), at(12), at(20), at(27)])).toEqual([]);
    expect(moved([at(5), at(13), at(21), at(29)])).toEqual([]);
  });

  it("is both hours of a day it meets twice on, beside two dates elsewhere", () => {
    const twice = [5, 12, 19].flatMap((day) => [at(day, 10), at(day)]);
    expect(moved([...twice, at(27), at(28)], 2)).toEqual([
      { weekday: 2, startMinutes: 10 * 60 },
      TUESDAY,
    ]);
  });
});

it("a date on another weekday is outside it, another hour of the same day is not", () => {
  const promised = toPromisedTimes([MONDAY]);
  expect(outsidePromisedDays(at(12), promised, ZONE)).toBe(true);
  expect(outsidePromisedDays(at(11, 8), promised, ZONE)).toBe(false);
  expect(outsidePromisedDays(at(12), [], ZONE)).toBe(false);
});
