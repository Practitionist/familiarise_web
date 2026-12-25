/**
 * What the week calendar draws and what a drag on it adds: the same rows as the
 * day list, overnight hours carried into the next day, the editor's own rules
 * for overlaps, and booked times placed on the schedule zone's clock.
 */
import { describe, expect, it } from "vitest";

import {
  addDayRange,
  bookedSegments,
  clockLabel,
  weekSegments,
} from "@/utils/schedule/week-calendar";
import { validRow } from "../fixtures/availability-editor";

const drawn = (slots: Parameters<typeof weekSegments>[0]) =>
  weekSegments(slots).map((s) => [
    s.column,
    s.day,
    s.index,
    s.from,
    s.to,
    s.carried,
    s.overlaps,
  ]);

describe("weekSegments", () => {
  it("draws overnight hours to midnight and on at the top of the next day, as one row", () => {
    expect(drawn({ friday: [validRow("22:00", "02:00")] })).toEqual([
      ["friday", "friday", 0, 1320, 1440, false, false],
      ["saturday", "friday", 0, 0, 120, true, false],
    ]);
  });

  it("carries Sunday night into Monday", () => {
    expect(
      drawn({ sunday: [validRow("23:00", "01:00")] }).map((s) => s[0]),
    ).toEqual(["monday", "sunday"]);
  });

  it("draws no second part for hours that end at midnight", () => {
    expect(drawn({ monday: [validRow("22:00", "00:00")] })).toEqual([
      ["monday", "monday", 0, 1320, 1440, false, false],
    ]);
  });

  it("leaves out rows marked wrong or half typed", () => {
    expect(
      drawn({
        monday: [
          { startTime: "09:00", endTime: "09:00", isValid: false },
          { startTime: "", endTime: "", isValid: false },
        ],
      }),
    ).toEqual([]);
  });

  it("marks both rows when last night's hours run into the morning's", () => {
    const flags = weekSegments({
      friday: [validRow("22:00", "02:00")],
      saturday: [validRow("01:00", "03:00")],
    }).map((s) => [s.column, s.from, s.overlaps]);
    expect(flags).toEqual([
      ["friday", 1320, false],
      ["saturday", 0, true],
      ["saturday", 60, true],
    ]);
  });

  it("places a :45 zone's quarter-hour times where they are", () => {
    expect(drawn({ monday: [validRow("09:15", "10:15")] })[0]).toEqual([
      "monday",
      "monday",
      0,
      555,
      615,
      false,
      false,
    ]);
  });
});

describe("addDayRange", () => {
  const add = (
    slots: Parameters<typeof addDayRange>[0],
    from: number,
    to: number,
    zone = "Asia/Kolkata",
    day = "monday",
  ) => addDayRange(slots, day, from, to, zone);
  const rows = (result: ReturnType<typeof addDayRange>, day = "monday") =>
    "slots" in result
      ? result.slots[day]?.map((r) => `${r.startTime}-${r.endTime}`)
      : result.problem;

  it("adds a row to an empty day", () => {
    const result = add({}, 600, 720);
    expect(rows(result)).toEqual(["10:00-12:00"]);
    expect("index" in result && result.index).toBe(0);
  });

  it("joins rows it overlaps or touches, keeping the others", () => {
    const slots = {
      monday: [validRow("10:00", "11:00"), validRow("18:00", "19:00")],
    };
    expect(rows(add(slots, 630, 720))).toEqual(["10:00-12:00", "18:00-19:00"]);
    expect(rows(add(slots, 660, 720))).toEqual(["10:00-12:00", "18:00-19:00"]);
  });

  it("joins onto an overnight row without moving its end", () => {
    const slots = { monday: [validRow("22:00", "02:00")] };
    expect(rows(add(slots, 1200, 1350))).toEqual(["20:00-02:00"]);
  });

  it("refuses a join longer than 12 hours, and keeps touching rows apart instead", () => {
    const slots = { monday: [validRow("06:00", "17:00")] };
    expect(rows(add(slots, 960, 1140))).toBe("A slot can be at most 12 hours");
    expect(rows(add(slots, 1020, 1140))).toEqual([
      "06:00-17:00",
      "17:00-19:00",
    ]);
  });

  it("refuses time that last night's overnight hours already hold", () => {
    const slots = { sunday: [validRow("22:00", "02:00")] };
    expect(rows(add(slots, 60, 180))).toBe(
      "That time is already open from Sunday's overnight hours.",
    );
    expect(rows(add(slots, 120, 180))).toEqual(["02:00-03:00"]);
  });

  it("snaps onto the booking grid and says so, as typing does", () => {
    // +12:45 on the date weekly rows are converted on.
    const result = add({}, 600, 660, "Pacific/Chatham");
    expect(rows(result)).toEqual(["10:15-11:15"]);
    expect("slots" in result && result.slots.monday[0].snapNotice).toMatch(
      /^Moved to 10:15–11:15/,
    );
  });

  it("stores a range that reaches midnight as ending at 00:00", () => {
    expect(rows(add({}, 1380, 1440))).toEqual(["23:00-00:00"]);
  });
});

describe("bookedSegments", () => {
  const booked = (startsAt: string, endsAt: string) => [
    { id: "o-1", title: "Career chat", startsAt, endsAt },
  ];
  const at = (startsAt: string, endsAt: string, zone: string) =>
    bookedSegments(booked(startsAt, endsAt), zone).map((s) => [
      s.column,
      s.from,
      s.to,
    ]);

  it("places a session on the schedule zone's day and clock", () => {
    // Monday 20:00 UTC is Tuesday 01:30 in Kolkata.
    expect(
      at("2026-12-28T20:00:00Z", "2026-12-28T21:00:00Z", "Asia/Kolkata"),
    ).toEqual([["tuesday", 90, 150]]);
  });

  it("follows the zone's offset on the session's own date, either side of daylight saving", () => {
    // 14:00 UTC: 9 am in New York in winter, 10 am once the clocks move.
    expect(
      at("2027-03-13T14:00:00Z", "2027-03-13T15:00:00Z", "America/New_York"),
    ).toEqual([["saturday", 540, 600]]);
    expect(
      at("2027-03-15T14:00:00Z", "2027-03-15T15:00:00Z", "America/New_York"),
    ).toEqual([["monday", 600, 660]]);
  });

  it("splits a session that crosses midnight", () => {
    expect(
      at("2026-12-28T17:30:00Z", "2026-12-28T19:30:00Z", "Asia/Kolkata"),
    ).toEqual([
      ["monday", 1380, 1440],
      ["tuesday", 0, 60],
    ]);
  });

  it("keeps the length of a session in the repeated autumn hour", () => {
    // 01:30 EDT to 01:00 EST: the wall clock runs backwards.
    expect(
      at("2026-11-01T05:30:00Z", "2026-11-01T06:00:00Z", "America/New_York"),
    ).toEqual([["sunday", 90, 120]]);
  });
});

describe("clockLabel", () => {
  it("reads as a 12-hour clock, midnight at either end of the day", () => {
    expect([0, 90, 720, 1320, 1440].map(clockLabel)).toEqual([
      "12:00 am",
      "1:30 am",
      "12:00 pm",
      "10:00 pm",
      "12:00 am",
    ]);
  });
});
