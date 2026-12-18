/**
 * The onboarding wizard keeps hours as it submits them: weekly rows as the
 * typed weekday with UTC minutes, custom dates as instants. Rows go into the
 * shared editor and come back out of it in the zones the step edits in, and a
 * round trip returns what was typed.
 */
import {
  onboardingHoursFromEditor,
  onboardingHoursToEditor,
  onboardingHoursZones,
} from "@/utils/schedule/onboarding-hours";
import type { SlotsType } from "@/utils/schedule/types";

const valid = (startTime: string, endTime: string) => ({
  startTime,
  endTime,
  isValid: true,
});
const both = (zone: string) => ({ weeklyTimezone: zone, customTimezone: zone });
const LA = "America/Los_Angeles";

const weeklyOut = (weeklySlots: SlotsType, zone: string) =>
  onboardingHoursFromEditor(
    { scheduleType: "WEEKLY", weeklySlots, customSlots: {} },
    both(zone),
  ).weeklySlots;

const customOut = (customSlots: SlotsType, zone: string) =>
  onboardingHoursFromEditor(
    { scheduleType: "CUSTOM", weeklySlots: {}, customSlots },
    both(zone),
  ).customSlots;

describe("weekly hours out of the editor", () => {
  it("are the typed weekday with UTC minutes in the editing zone", () => {
    expect(weeklyOut({ monday: [valid("09:00", "10:00")] }, LA)).toEqual([
      {
        startDay: "MONDAY",
        endDay: "MONDAY",
        startTimeUtc: 1020,
        endTimeUtc: 1080,
      },
    ]);
    expect(
      weeklyOut({ monday: [valid("09:00", "10:00")] }, "Asia/Kolkata"),
    ).toEqual([
      {
        startDay: "MONDAY",
        endDay: "MONDAY",
        startTimeUtc: 210,
        endTimeUtc: 270,
      },
    ]);
  });

  it("keep the typed weekday when the window is on the next UTC day", () => {
    expect(weeklyOut({ monday: [valid("20:00", "21:00")] }, LA)).toEqual([
      {
        startDay: "MONDAY",
        endDay: "MONDAY",
        startTimeUtc: 240,
        endTimeUtc: 300,
      },
    ]);
  });

  it("do not depend on the date they are typed on, in a week the clocks change", () => {
    const typed = { monday: [valid("09:00", "10:00")] };
    jest.useFakeTimers();
    try {
      // The Saturday before and the Monday after Los Angeles springs forward.
      jest.setSystemTime(new Date("2026-03-07T18:00:00.000Z"));
      const before = weeklyOut(typed, LA);
      jest.setSystemTime(new Date("2026-03-09T18:00:00.000Z"));
      expect(weeklyOut(typed, LA)).toEqual(before);
    } finally {
      jest.useRealTimers();
    }
  });

  it("leave out a row that is half typed or marked wrong", () => {
    expect(
      weeklyOut(
        {
          monday: [
            valid("09:00", "10:00"),
            { startTime: "11:00", endTime: "", isValid: false },
            { startTime: "09:30", endTime: "10:30", isValid: false },
          ],
        },
        "Asia/Kolkata",
      ),
    ).toHaveLength(1);
  });
});

describe("custom dates out of the editor", () => {
  it("are instants of the typed date and time in the editing zone", () => {
    expect(customOut({ "2026-01-06": [valid("10:00", "12:00")] }, LA)).toEqual([
      {
        startsAt: "2026-01-06T18:00:00.000Z",
        endsAt: "2026-01-06T20:00:00.000Z",
      },
    ]);
  });

  it("follow the zone's offset on each date across a clock change", () => {
    expect(
      customOut(
        {
          "2026-03-07": [valid("09:00", "11:00")],
          "2026-03-08": [valid("09:00", "11:00")],
        },
        LA,
      ),
    ).toEqual([
      {
        startsAt: "2026-03-07T17:00:00.000Z",
        endsAt: "2026-03-07T19:00:00.000Z",
      },
      {
        startsAt: "2026-03-08T16:00:00.000Z",
        endsAt: "2026-03-08T18:00:00.000Z",
      },
    ]);
  });

  it("move a quarter-hour-offset zone's time forward onto the half-hour grid", () => {
    // 09:00 in Kathmandu is 03:15 UTC; the stored window starts at 03:30.
    expect(
      customOut({ "2026-03-10": [valid("09:00", "10:00")] }, "Asia/Kathmandu"),
    ).toEqual([
      {
        startsAt: "2026-03-10T03:30:00.000Z",
        endsAt: "2026-03-10T04:30:00.000Z",
      },
    ]);
  });
});

describe("a round trip through the wizard's stored hours", () => {
  const week: SlotsType = {
    monday: [valid("09:00", "12:00"), valid("14:00", "17:30")],
    friday: [valid("22:00", "02:00")],
    sunday: [valid("00:00", "06:00")],
  };
  const dates: SlotsType = {
    "2026-03-07": [valid("09:00", "11:00")],
    "2026-03-08": [valid("09:00", "11:00"), valid("20:00", "23:30")],
  };

  /** Each row's times; the reader's overnight-in-UTC hint is not part of what was typed. */
  const typedTimes = (slots: SlotsType) =>
    Object.fromEntries(
      Object.entries(slots).map(([day, rows]) => [
        day,
        rows.map((slot) => valid(slot.startTime, slot.endTime)),
      ]),
    );

  it.each([LA, "Asia/Kolkata", "Europe/London", "Australia/Sydney"])(
    "returns the weekly hours typed in %s",
    (zone) => {
      const stored = onboardingHoursFromEditor(
        { scheduleType: "WEEKLY", weeklySlots: week, customSlots: {} },
        both(zone),
      );
      const read = onboardingHoursToEditor(stored, both(zone));
      expect(typedTimes(read.weeklySlots)).toEqual(week);
      expect(read.scheduleType).toBe("WEEKLY");
      expect(read.customSlots).toEqual({});
    },
  );

  it.each([LA, "Asia/Kolkata", "Europe/London"])(
    "returns the custom dates typed in %s, on the days they were typed under",
    (zone) => {
      const stored = onboardingHoursFromEditor(
        { scheduleType: "CUSTOM", weeklySlots: {}, customSlots: dates },
        both(zone),
      );
      expect(onboardingHoursToEditor(stored, both(zone))).toEqual({
        scheduleType: "CUSTOM",
        weeklySlots: {},
        customSlots: dates,
      });
    },
  );

  it("keeps both arms' rows whichever type is chosen", () => {
    const stored = onboardingHoursFromEditor(
      { scheduleType: "CUSTOM", weeklySlots: week, customSlots: dates },
      both("Asia/Kolkata"),
    );
    expect(stored.weeklySlots).toHaveLength(4);
    expect(stored.customSlots).toHaveLength(3);
  });

  it("reads nothing stored as an empty weekly schedule", () => {
    expect(onboardingHoursToEditor({}, both("Asia/Kolkata"))).toEqual({
      scheduleType: "WEEKLY",
      weeklySlots: {},
      customSlots: {},
    });
  });

  it("reads each arm in its own zone", () => {
    const stored = {
      scheduleType: "CUSTOM" as const,
      weeklySlots: weeklyOut(
        { monday: [valid("09:00", "10:00")] },
        "Asia/Kolkata",
      ),
      customSlots: customOut({ "2026-01-06": [valid("10:00", "12:00")] }, LA),
    };
    expect(
      onboardingHoursToEditor(stored, {
        weeklyTimezone: "Asia/Kolkata",
        customTimezone: LA,
      }),
    ).toEqual({
      scheduleType: "CUSTOM",
      weeklySlots: { monday: [valid("09:00", "10:00")] },
      customSlots: { "2026-01-06": [valid("10:00", "12:00")] },
    });
  });
});

describe("the zones the wizard's step edits in", () => {
  it("is the device's zone for both arms when the account has no zone yet", () => {
    expect(onboardingHoursZones(undefined, LA)).toEqual(both(LA));
    expect(onboardingHoursZones(null, LA)).toEqual(both(LA));
    expect(onboardingHoursZones("", LA)).toEqual(both(LA));
  });

  it("is the account's zone for weekly hours and the device's for custom dates", () => {
    expect(onboardingHoursZones("Asia/Kolkata", LA)).toEqual({
      weeklyTimezone: "Asia/Kolkata",
      customTimezone: LA,
    });
  });

  it("names the weekly zone as the sync stores it", () => {
    expect(onboardingHoursZones(undefined, "Asia/Calcutta")).toEqual({
      weeklyTimezone: "Asia/Kolkata",
      customTimezone: "Asia/Calcutta",
    });
  });
});
