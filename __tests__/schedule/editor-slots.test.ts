/**
 * How stored hours become the editor's rows: weekly rows from their local
 * columns, custom windows by the day they start on in the zone they are read
 * in, both sorted once on load.
 */
import {
  customDateKey,
  customWindowsToSlots,
  weeklyRowsToSlots,
  type WeeklyRowForEditor,
} from "@/utils/schedule/editor-slots";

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
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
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
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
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
