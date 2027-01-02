/** The weekly times a class promises, read from its sessions in its own zone. */
import { describe, expect, it } from "vitest";

import {
  fromPromisedTimes,
  outsidePromisedDays,
  promiseOf,
  toPromisedTimes,
} from "@/lib/booking/class-rhythm";

const ZONE = "Asia/Kolkata";
/** 6 pm in India on a day of January 2027; the 4th is a Monday. */
const at = (day: number, hour = 18) =>
  new Date(Date.UTC(2027, 0, day, hour - 6, 30));
const MONDAY = { weekday: 1, startMinutes: 18 * 60 };
const mondays = [4, 11, 18, 25].map((day) => at(day));
const promise = (starts: Date[], perWeek = 1, stored: number[] = []) =>
  fromPromisedTimes(promiseOf({ starts, zone: ZONE, perWeek, stored }));

describe("what a class promises", () => {
  it("is its weekday and usual time, on the class's own clock", () => {
    expect(promise([...mondays.slice(1), at(4, 20)])).toEqual([MONDAY]);
    // Half past midnight on Tuesday in India is still Monday in UTC.
    const late = new Date("2027-01-04T19:00:00.000Z");
    expect(promise([late])).toEqual([{ weekday: 2, startMinutes: 30 }]);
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

it("a date on another weekday is outside it, another hour of the same day is not", () => {
  const promised = toPromisedTimes([MONDAY]);
  expect(outsidePromisedDays(at(12), promised, ZONE)).toBe(true);
  expect(outsidePromisedDays(at(11, 8), promised, ZONE)).toBe(false);
  expect(outsidePromisedDays(at(12), [], ZONE)).toBe(false);
});
