/**
 * How stored hours become the editor's rows: weekly rows from their local
 * columns, custom windows by the day they start on in the zone they are read
 * in, both sorted once on load.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import {
  copyDayWindows,
  customDateKey,
  customWindowsToSlots,
  weeklyRowsToSlots,
  type WeeklyRowForEditor,
} from "@/utils/schedule/editor-slots";
import {
  availabilitySaveBlocker,
  validateAllSlotsDetailed,
} from "@/utils/scheduling-engine/interval-validation";
import type { SlotsType } from "@/utils/schedule/types";

const weeklyRow = (
  day: WeeklyRowForEditor["localStartDay"],
  start: number,
  end: number,
  overrides: Partial<WeeklyRowForEditor> = {},
): WeeklyRowForEditor => ({
  timezone: "Asia/Kolkata",
  localStartDay: day,
  localEndDay: day,
  localStartMinutes: start,
  localEndMinutes: end,
  startDay: day ?? "MONDAY",
  endDay: day ?? "MONDAY",
  ...overrides,
});

describe("weeklyRowsToSlots", () => {
  let warn: MockInstance;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it("reads the local columns, grouped by lowercase local day and sorted by start", () => {
    expect(
      weeklyRowsToSlots([
        weeklyRow("TUESDAY", 1080, 1200),
        weeklyRow("TUESDAY", 600, 720),
        weeklyRow("FRIDAY", 540, 570),
      ]),
    ).toEqual({
      tuesday: [
        { startTime: "10:00", endTime: "12:00", isValid: true },
        { startTime: "18:00", endTime: "20:00", isValid: true },
      ],
      friday: [{ startTime: "09:00", endTime: "09:30", isValid: true }],
    });
  });

  it("keeps an overnight window on the day it starts", () => {
    expect(
      weeklyRowsToSlots([
        weeklyRow("FRIDAY", 1320, 120, { localEndDay: "SATURDAY" }),
      ]),
    ).toEqual({
      friday: [{ startTime: "22:00", endTime: "02:00", isValid: true }],
    });
  });

  it("leaves out a row without local columns and says so", () => {
    expect(
      weeklyRowsToSlots([
        weeklyRow("MONDAY", 600, 660, { timezone: null }),
        weeklyRow("MONDAY", 720, 780),
      ]),
    ).toEqual({
      monday: [{ startTime: "12:00", endTime: "13:00", isValid: true }],
    });
    expect(warn).toHaveBeenCalledWith(
      "Weekly slot without usable local columns",
    );
  });

  it("is empty for no rows", () => {
    expect(weeklyRowsToSlots([])).toEqual({});
    expect(weeklyRowsToSlots(undefined)).toEqual({});
  });
});

describe("customWindowsToSlots", () => {
  // 10:00 to 12:00 on Tuesday 6 January 2026 in Kolkata.
  const window = {
    startsAt: "2026-01-06T04:30:00.000Z",
    endsAt: "2026-01-06T06:30:00.000Z",
  };

  it("groups a window under the day it starts on in the zone it is read in", () => {
    expect(customWindowsToSlots([window], "Asia/Kolkata")).toEqual({
      "2026-01-06": [{ startTime: "10:00", endTime: "12:00", isValid: true }],
    });
    expect(customWindowsToSlots([window], "America/Los_Angeles")).toEqual({
      "2026-01-05": [{ startTime: "20:30", endTime: "22:30", isValid: true }],
    });
    expect(customWindowsToSlots([window], "Asia/Kathmandu")).toEqual({
      "2026-01-06": [{ startTime: "10:15", endTime: "12:15", isValid: true }],
    });
  });

  it("reads Date instants and JSON strings alike, sorted within the day", () => {
    expect(
      customWindowsToSlots(
        [
          {
            startsAt: new Date("2026-01-06T12:30:00.000Z"),
            endsAt: new Date("2026-01-06T13:30:00.000Z"),
          },
          window,
        ],
        "Asia/Kolkata",
      ),
    ).toEqual({
      "2026-01-06": [
        { startTime: "10:00", endTime: "12:00", isValid: true },
        { startTime: "18:00", endTime: "19:00", isValid: true },
      ],
    });
  });

  it("keeps the wall clock on both sides of a daylight-saving change", () => {
    // 09:00 to 11:00 in Los Angeles the day before and the day of 8 March 2026.
    expect(
      customWindowsToSlots(
        [
          {
            startsAt: "2026-03-07T17:00:00.000Z",
            endsAt: "2026-03-07T19:00:00.000Z",
          },
          {
            startsAt: "2026-03-08T16:00:00.000Z",
            endsAt: "2026-03-08T18:00:00.000Z",
          },
        ],
        "America/Los_Angeles",
      ),
    ).toEqual({
      "2026-03-07": [{ startTime: "09:00", endTime: "11:00", isValid: true }],
      "2026-03-08": [{ startTime: "09:00", endTime: "11:00", isValid: true }],
    });
  });

  it("leaves out a window that does not parse", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(
      customWindowsToSlots(
        [{ startsAt: "not a date", endsAt: window.endsAt }, window],
        "Asia/Kolkata",
      ),
    ).toEqual({
      "2026-01-06": [{ startTime: "10:00", endTime: "12:00", isValid: true }],
    });
    warn.mockRestore();
  });
});

describe("customDateKey", () => {
  it("is the calendar day of the instant in the given zone", () => {
    const instant = new Date("2026-01-05T20:00:00.000Z");
    expect(customDateKey(instant, "Asia/Kolkata")).toBe("2026-01-06");
    expect(customDateKey(instant, "America/Los_Angeles")).toBe("2026-01-05");
    expect(customDateKey(instant, "UTC")).toBe("2026-01-05");
  });
});

describe("copyDayWindows", () => {
  const valid = (startTime: string, endTime: string) => ({
    startTime,
    endTime,
    isValid: true,
  });
  const times = (slots: SlotsType, day: string) =>
    (slots[day] ?? []).map((slot) => `${slot.startTime}-${slot.endTime}`);

  it("copies every window of a day with several, in the same order", () => {
    const week = {
      monday: [valid("09:00", "12:00"), valid("14:00", "17:30")],
    };
    const copied = copyDayWindows(week, "monday", ["tuesday", "friday"]);
    expect(copied).toEqual({
      monday: week.monday,
      tuesday: [valid("09:00", "12:00"), valid("14:00", "17:30")],
      friday: [valid("09:00", "12:00"), valid("14:00", "17:30")],
    });
    expect(copied.tuesday[0]).not.toBe(week.monday[0]);
  });

  it("replaces the hours a chosen day already has, and leaves other days alone", () => {
    const week = {
      monday: [valid("09:00", "12:00")],
      tuesday: [valid("06:00", "07:00"), valid("20:00", "21:00")],
      wednesday: [valid("10:00", "11:00")],
    };
    const copied = copyDayWindows(week, "monday", ["tuesday"]);
    expect(times(copied, "tuesday")).toEqual(["09:00-12:00"]);
    expect(copied.wednesday).toBe(week.wednesday);
    expect(copied.monday).toBe(week.monday);
  });

  it("does not change the week it was given", () => {
    const week = {
      monday: [valid("09:00", "12:00")],
      tuesday: [valid("06:00", "07:00")],
    };
    copyDayWindows(week, "monday", ["tuesday"]);
    expect(times(week, "tuesday")).toEqual(["06:00-07:00"]);
  });

  it("copies an overnight window whole, onto the day it starts", () => {
    const week = { friday: [valid("22:00", "02:00")] };
    const copied = copyDayWindows(week, "friday", ["monday"]);
    expect(copied.monday).toEqual([valid("22:00", "02:00")]);
    expect(validateAllSlotsDetailed(copied)).toEqual({
      isValid: true,
      errors: [],
    });
  });

  it("leaves an overnight tail that now overlaps the next day for the save to refuse", () => {
    const week = {
      monday: [valid("01:00", "03:00"), valid("22:00", "02:00")],
    };
    const copied = copyDayWindows(week, "monday", ["tuesday"]);
    expect(times(copied, "tuesday")).toEqual(["01:00-03:00", "22:00-02:00"]);
    const { isValid, errors } = validateAllSlotsDetailed(copied);
    expect(isValid).toBe(false);
    expect(errors.join(" ")).toContain("Overnight tail overlaps");
    expect(availabilitySaveBlocker(copied)).toMatch(
      /^Fix this before saving: /,
    );
  });

  it("drops the typed-edit notes: the snap notice and the overnight hint", () => {
    const week = {
      monday: [
        {
          ...valid("09:15", "10:15"),
          snapNotice: "Moved to 09:15–10:15.",
          isOvernightUTC: true,
        },
      ],
    };
    expect(copyDayWindows(week, "monday", ["tuesday"]).tuesday).toEqual([
      valid("09:15", "10:15"),
    ]);
  });

  it("carries a row's problem with it instead of calling the copy valid", () => {
    const week = {
      monday: [valid("09:00", "11:00"), valid("10:00", "12:00")],
    };
    const copied = copyDayWindows(week, "monday", ["tuesday"]);
    expect(copied.tuesday.map((slot) => slot.isValid)).toEqual([false, false]);
  });

  it("skips a half-typed row, and copies nothing when no row is complete", () => {
    const blank = { startTime: "", endTime: "", isValid: false };
    const week = {
      monday: [valid("09:00", "10:00"), blank],
      tuesday: [valid("06:00", "07:00")],
    };
    expect(
      times(copyDayWindows(week, "monday", ["tuesday"]), "tuesday"),
    ).toEqual(["09:00-10:00"]);
    const empty = { monday: [blank], tuesday: [valid("06:00", "07:00")] };
    expect(copyDayWindows(empty, "monday", ["tuesday"])).toBe(empty);
    expect(copyDayWindows(empty, "sunday", ["tuesday"])).toBe(empty);
  });

  it("never copies a day onto itself, and no chosen day is no change", () => {
    const week = { monday: [valid("09:00", "10:00")] };
    expect(copyDayWindows(week, "monday", ["monday"])).toBe(week);
    expect(copyDayWindows(week, "monday", [])).toBe(week);
  });
});
