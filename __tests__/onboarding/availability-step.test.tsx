/**
 * The wizard's availability step mounts the shared hours editor: the same
 * named inputs, typed order, grid snap, validation and copy as the
 * Availability page, with the wizard's own stored hours going in and coming out.
 */
// TextEncoder for the draft's size gate; jsdom has none.
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import "../booking-algorithm/setup";
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";

let mockDeviceZone: string | null = vi.hoisted(() => "America/Los_Angeles");
vi.mock("../../hooks/useTimezone", () => ({
  useTimezone: () => ({ timezone: mockDeviceZone, isLoading: false }),
}));

import ExpertAvailabilityStep from "@/app/form/onboarding/components/ExpertAvailabilityStep";
import {
  PreferredScheduleFormSchema,
  type OnboardingFormData,
} from "@/utils/onboarding";
import {
  resolveWeeklyTimezone,
  weeklyLocalColumnsForSave,
} from "@/lib/scheduling/weeklyUtcOffset";
import { weeklyRowIntervalsInRange } from "@/utils/schedule/weekly-projection";
import {
  encodeDraftForSaveDetailed,
  readStoredDraftPayload,
} from "@/utils/onboarding-draft";
import {
  addSlot,
  chooseScheduleType,
  copyHours,
  freezeNow,
  shownTimes,
  stubResizeObserver,
  tabStops,
  typeSlot,
} from "../fixtures/availability-editor";

type Stored = Partial<OnboardingFormData>;

function renderStep(initialData: Stored = {}) {
  const onNext = vi.fn<(...args: [Stored]) => void>();
  const onBack = vi.fn();
  const view = render(
    <ExpertAvailabilityStep
      onNext={onNext}
      onBack={onBack}
      initialData={initialData}
    />,
  );
  return { onNext, onBack, ...view };
}

const continueButton = () => screen.getByRole("button", { name: "Continue" });

/** Presses Continue and returns what the step handed the wizard. */
function continued(onNext: Mock<(...args: [Stored]) => void>): Stored {
  fireEvent.click(continueButton());
  expect(onNext).toHaveBeenCalledTimes(1);
  return onNext.mock.calls[0][0];
}

beforeAll(stubResizeObserver);
beforeEach(() => {
  mockDeviceZone = "America/Los_Angeles";
});

describe("the weekly arm in the wizard", () => {
  it("opens on weekly hours, names the zone, and cannot continue with no hours", () => {
    renderStep();
    expect(screen.getByText(/^Times are in /).textContent).toBe(
      "Times are in America/Los_Angeles and follow daylight saving automatically.",
    );
    expect(continueButton()).toBeDisabled();
    expect(continueButton()).toHaveAccessibleDescription(
      "Add at least one window of 30 minutes to 12 hours to continue.",
    );
  });

  it("hands the wizard the typed weekday with UTC minutes in the device zone", () => {
    const { onNext } = renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "10:00");

    expect(continueButton()).toBeEnabled();
    expect(continued(onNext)).toEqual({
      scheduleType: "WEEKLY",
      weeklySlots: [
        {
          startDay: "MONDAY",
          endDay: "MONDAY",
          startTimeUtc: 1020,
          endTimeUtc: 1080,
        },
      ],
      customSlots: [],
    });
  });

  it("keeps rows in the order they were typed while they are edited", () => {
    renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "14:00", "15:00");
    addSlot("Monday");
    typeSlot("Monday", 2, "09:00", "10:00");
    expect(shownTimes("Monday")).toEqual(["14:00-15:00", "09:00-10:00"]);

    // A new empty row goes last, under the rows already typed.
    addSlot("Monday");
    expect(shownTimes("Monday")).toEqual(["14:00-15:00", "09:00-10:00", "-"]);
  });

  it("deletes a row with a named button", () => {
    renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "10:00");
    addSlot("Monday");
    typeSlot("Monday", 2, "11:00", "12:00");

    fireEvent.click(
      screen.getByRole("button", { name: "Remove slot 1 for Monday" }),
    );
    expect(shownTimes("Monday")).toEqual(["11:00-12:00"]);
  });

  it("marks a window that is too short, says why, and blocks Continue", () => {
    renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "09:15");

    const start = screen.getByLabelText("Monday start, slot 1");
    expect(start).toHaveAttribute("aria-invalid", "true");
    expect(start).toHaveAccessibleDescription(
      "A slot must be at least 30 minutes",
    );
    expect(continueButton()).toBeDisabled();
  });

  it("accepts an overnight window and counts it", () => {
    const { onNext } = renderStep();
    addSlot("Friday");
    typeSlot("Friday", 1, "22:00", "02:00");

    expect(screen.getByText(/1 overnight/)).toBeTruthy();
    // 22:00 Friday in Los Angeles is 06:00 UTC on the next day.
    expect(continued(onNext).weeklySlots).toEqual([
      {
        startDay: "FRIDAY",
        endDay: "FRIDAY",
        startTimeUtc: 360,
        endTimeUtc: 600,
      },
    ]);
  });

  it("says when the half-hour grid moved a typed time, in a quarter-hour-offset zone", () => {
    mockDeviceZone = "Australia/Eucla";
    renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "10:00");

    expect(shownTimes("Monday")).toEqual(["09:15-10:15"]);
    expect(
      screen.getByLabelText("Monday start, slot 1"),
    ).toHaveAccessibleDescription(
      "Moved to 09:15–10:15 so it starts on the half-hour booking grid.",
    );
  });

  it("copies a day's hours to the ticked days, and they reach the wizard", () => {
    const { onNext } = renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "10:00");
    addSlot("Tuesday");
    typeSlot("Tuesday", 1, "20:00", "21:00");

    copyHours("Monday", ["Tuesday", "Thursday"]);

    expect(shownTimes("Tuesday")).toEqual(["09:00-10:00"]);
    expect(shownTimes("Thursday")).toEqual(["09:00-10:00"]);
    expect(continued(onNext).weeklySlots?.map((slot) => slot.startDay)).toEqual(
      ["MONDAY", "TUESDAY", "THURSDAY"],
    );
  });
});

describe("the wizard's stored hours and the step", () => {
  it("shows stored weekly hours again exactly as they were typed", () => {
    const first = renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "12:00");
    addSlot("Friday");
    typeSlot("Friday", 1, "22:00", "02:00");
    const stored = continued(first.onNext);
    first.unmount();

    renderStep(stored);
    expect(shownTimes("Monday")).toEqual(["09:00-12:00"]);
    expect(shownTimes("Friday")).toEqual(["22:00-02:00"]);
    expect(continueButton()).toBeEnabled();
  });

  it("hours handed to the wizard survive its draft's write and read, and show again", () => {
    const first = renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "12:00");
    addSlot("Monday");
    typeSlot("Monday", 2, "14:00", "17:30");
    const handed = continued(first.onNext);
    first.unmount();

    // What the wizard autosaves once the step's data is in its form state.
    const saved = encodeDraftForSaveDetailed({
      path: "EXPERT",
      currentStep: 3,
      payload: { path: "EXPERT", ...handed },
      baseVersion: 0,
    });
    if (!saved.ok) throw new Error(`draft refused: ${saved.reason}`);
    const { payload, reason } = readStoredDraftPayload(
      JSON.parse(JSON.stringify(saved.value.payload)),
    );
    expect(reason).toBeNull();

    renderStep(PreferredScheduleFormSchema.parse(payload));
    expect(shownTimes("Monday")).toEqual(["09:00-12:00", "14:00-17:30"]);
    expect(continueButton()).toBeEnabled();
  });

  it("an edited step keeps its rows when the wizard re-renders it", () => {
    const stored: Stored = {
      scheduleType: "WEEKLY",
      weeklySlots: [
        {
          startDay: "MONDAY",
          endDay: "MONDAY",
          startTimeUtc: 1020,
          endTimeUtc: 1080,
        },
      ],
    };
    const { rerender, onNext, onBack } = renderStep(stored);
    expect(shownTimes("Monday")).toEqual(["09:00-10:00"]);
    typeSlot("Monday", 1, "09:00", "11:30");

    rerender(
      <ExpertAvailabilityStep
        onNext={onNext}
        onBack={onBack}
        initialData={{ ...stored }}
      />,
    );
    expect(shownTimes("Monday")).toEqual(["09:00-11:30"]);
  });

  it("switching the schedule type keeps the hours typed for the other type", () => {
    renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "10:00");

    chooseScheduleType("Only on chosen dates");
    expect(
      screen.getByText(
        'Only the chosen type is saved. The 1 time range under "Same hours every week" is kept while you edit and discarded once your hours are saved.',
      ),
    ).toBeTruthy();
    chooseScheduleType("Same hours every week");
    expect(shownTimes("Monday")).toEqual(["09:00-10:00"]);
  });

  it("Back goes back without handing the wizard anything", () => {
    const { onNext, onBack } = renderStep();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onNext).not.toHaveBeenCalled();
  });
});

describe("the custom-dates arm in the wizard", () => {
  // Friday 2 January 2026, midday in Los Angeles.
  beforeEach(() => freezeNow("2026-01-02T20:00:00.000Z"));
  afterEach(() => vi.useRealTimers());

  const pickDate = (name: string) =>
    fireEvent.click(screen.getByRole("button", { name }));

  it("names the zone, and hands the wizard instants of the typed date and time", () => {
    const { onNext } = renderStep();
    chooseScheduleType("Only on chosen dates");
    expect(screen.getByText(/^Dates and times are in /).textContent).toBe(
      "Dates and times are in America/Los_Angeles.",
    );

    pickDate("Tuesday, January 6, 2026");
    typeSlot("Tuesday, January 6", 1, "10:00", "12:00");

    expect(continued(onNext)).toEqual({
      scheduleType: "CUSTOM",
      weeklySlots: [],
      customSlots: [
        {
          startsAt: "2026-01-06T18:00:00.000Z",
          endsAt: "2026-01-06T20:00:00.000Z",
        },
      ],
    });
  });

  it("does not offer a day that is already over, and names it as past", () => {
    renderStep();
    chooseScheduleType("Only on chosen dates");
    const yesterday = screen.getByRole("button", {
      name: "Thursday, January 1, 2026, in the past",
    });
    expect(yesterday.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(yesterday);
    expect(screen.queryByLabelText(/^Thursday, January 1 start/)).toBeNull();
  });

  it("shows stored dates again under the days they were typed under", () => {
    const first = renderStep();
    chooseScheduleType("Only on chosen dates");
    pickDate("Tuesday, January 6, 2026");
    typeSlot("Tuesday, January 6", 1, "20:00", "23:30");
    const stored = continued(first.onNext);
    first.unmount();

    renderStep(stored);
    expect(shownTimes("Tuesday, January 6")).toEqual(["20:00-23:30"]);
  });
});

describe("an account that already has a time zone, on a device in another", () => {
  // Adding an expert profile: the account is Asia/Kolkata, the laptop Los Angeles.
  const ACCOUNT: Stored = { timezone: "Asia/Kolkata" };

  it("types weekly hours in the account's zone: Monday 20:00 is kept as Monday 20:00 there", () => {
    const { onNext } = renderStep(ACCOUNT);
    addSlot("Monday");
    typeSlot("Monday", 1, "20:00", "21:00");
    const [row] = continued(onNext).weeklySlots ?? [];

    // What the onboarding sync stores: the account's zone, its offset added back.
    const kept = weeklyLocalColumnsForSave(
      row,
      resolveWeeklyTimezone(ACCOUNT.timezone),
    );
    expect(kept).toEqual({
      timezone: "Asia/Kolkata",
      localStartDay: "MONDAY",
      localEndDay: "MONDAY",
      localStartMinutes: 20 * 60,
      localEndMinutes: 21 * 60,
    });
    // The time learners are offered is Monday 20:00 in Kolkata, not a day early.
    expect(
      weeklyRowIntervalsInRange(
        kept,
        new Date("2026-01-05T00:00:00+05:30"),
        new Date("2026-01-12T00:00:00+05:30"),
      ),
    ).toEqual([
      {
        start: new Date("2026-01-05T14:30:00.000Z"),
        end: new Date("2026-01-05T15:30:00.000Z"),
      },
    ]);
  });

  it("says the weekly times are in the account's zone, and that this device is in another", () => {
    renderStep(ACCOUNT);
    expect(screen.getByText(/^Times are in /).textContent).toBe(
      "Times are in Asia/Kolkata and follow daylight saving automatically. This is your account's time zone.",
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "You're viewing in America/Los_Angeles; your schedule is in Asia/Kolkata.",
    );
  });

  it("shows stored weekly hours in the account's zone again", () => {
    const first = renderStep(ACCOUNT);
    addSlot("Monday");
    typeSlot("Monday", 1, "20:00", "21:00");
    const stored = continued(first.onNext);
    first.unmount();

    renderStep({ ...ACCOUNT, ...stored });
    expect(shownTimes("Monday")).toEqual(["20:00-21:00"]);
  });

  describe("custom dates", () => {
    afterEach(() => vi.useRealTimers());

    it("are typed in the account's zone too, under the same kind of line", () => {
      freezeNow("2026-01-02T20:00:00.000Z");
      const { onNext } = renderStep(ACCOUNT);
      chooseScheduleType("Only on chosen dates");
      expect(screen.getByText(/^Dates and times are in /).textContent).toBe(
        "Dates and times are in Asia/Kolkata. This is your account's time zone.",
      );
      expect(
        screen.getAllByRole("alert").map((alert) => alert.textContent),
      ).toEqual([
        "You're viewing in America/Los_Angeles; your schedule is in Asia/Kolkata.",
      ]);

      fireEvent.click(
        screen.getByRole("button", { name: "Tuesday, January 6, 2026" }),
      );
      typeSlot("Tuesday, January 6", 1, "10:00", "12:00");
      // 10:00 on 6 January in Kolkata.
      const stored = continued(onNext);
      expect(stored.customSlots).toEqual([
        {
          startsAt: "2026-01-06T04:30:00.000Z",
          endsAt: "2026-01-06T06:30:00.000Z",
        },
      ]);
    });

    it("show again under the account zone's day and clock", () => {
      freezeNow("2026-01-02T20:00:00.000Z");
      renderStep({
        ...ACCOUNT,
        scheduleType: "CUSTOM",
        customSlots: [
          {
            startsAt: "2026-01-06T04:30:00.000Z",
            endsAt: "2026-01-06T06:30:00.000Z",
          },
        ],
      });
      expect(shownTimes("Tuesday, January 6")).toEqual(["10:00-12:00"]);
      expect(screen.queryByLabelText(/^Monday, January 5 start/)).toBeNull();
    });

    it("today is the account zone's today: a day already begun there can be added, the day before cannot", () => {
      // 01:30 on Tuesday 6 January in Kolkata; still midday Monday in Los Angeles.
      freezeNow("2026-01-05T20:00:00.000Z");
      renderStep(ACCOUNT);
      chooseScheduleType("Only on chosen dates");
      expect(
        screen
          .getByRole("button", { name: /^Monday, January 5, 2026/ })
          .getAttribute("aria-label"),
      ).toBe("Monday, January 5, 2026, in the past");
      expect(
        screen
          .getByRole("button", { name: /^Tuesday, January 6, 2026/ })
          .getAttribute("aria-disabled"),
      ).toBeNull();
    });

    it("the calendar opens on the account zone's month at a month end", () => {
      // 00:30 on 1 February in Kolkata; 11:00 on 31 January in Los Angeles.
      freezeNow("2026-01-31T19:00:00.000Z");
      renderStep(ACCOUNT);
      chooseScheduleType("Only on chosen dates");
      expect(screen.getByText("February 2026")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
      expect(screen.getByText("January 2026")).toBeTruthy();
      expect(
        screen.getByRole("button", {
          name: "Saturday, January 31, 2026, in the past",
        }),
      ).toBeTruthy();
    });
  });

  it("a Kathmandu account's custom time moves to the time the wizard is handed, with the notice", () => {
    freezeNow("2026-01-02T20:00:00.000Z");
    try {
      const { onNext } = renderStep({ timezone: "Asia/Kathmandu" });
      chooseScheduleType("Only on chosen dates");
      fireEvent.click(
        screen.getByRole("button", { name: "Tuesday, January 6, 2026" }),
      );
      typeSlot("Tuesday, January 6", 1, "10:00", "12:00");

      expect(shownTimes("Tuesday, January 6")).toEqual(["10:15-12:15"]);
      expect(
        screen.getByLabelText("Tuesday, January 6 start, slot 1"),
      ).toHaveAccessibleDescription(
        "Moved to 10:15–12:15 so it starts on the half-hour booking grid.",
      );
      // 10:15 on 6 January in Kathmandu.
      expect(continued(onNext).customSlots).toEqual([
        {
          startsAt: "2026-01-06T04:30:00.000Z",
          endsAt: "2026-01-06T06:30:00.000Z",
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("types a date either side of a clock change in the account zone's time, from a device with no clock change", () => {
    mockDeviceZone = "Asia/Kolkata";
    // Monday 2 March 2026; Los Angeles springs forward on Sunday 8 March.
    freezeNow("2026-03-02T18:00:00.000Z");
    try {
      const { onNext } = renderStep({ timezone: "America/Los_Angeles" });
      chooseScheduleType("Only on chosen dates");
      for (const day of ["Saturday, March 7", "Sunday, March 8"]) {
        fireEvent.click(screen.getByRole("button", { name: `${day}, 2026` }));
        typeSlot(day, 1, "09:00", "11:00");
      }
      const stored = continued(onNext);
      expect(stored.customSlots).toEqual([
        {
          startsAt: "2026-03-07T17:00:00.000Z",
          endsAt: "2026-03-07T19:00:00.000Z",
        },
        {
          startsAt: "2026-03-08T16:00:00.000Z",
          endsAt: "2026-03-08T18:00:00.000Z",
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an account zone that is the device's own changes nothing", () => {
    const { onNext } = renderStep({ timezone: "America/Los_Angeles" });
    expect(screen.getByText(/^Times are in /).textContent).toBe(
      "Times are in America/Los_Angeles and follow daylight saving automatically.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "10:00");
    expect(continued(onNext).weeklySlots).toEqual([
      {
        startDay: "MONDAY",
        endDay: "MONDAY",
        startTimeUtc: 1020,
        endTimeUtc: 1080,
      },
    ]);
  });
});

describe("the step by keyboard", () => {
  it("names the schedule-type group and both of its choices", () => {
    renderStep();
    const group = screen.getByRole("group", { name: "Schedule type" });
    expect(
      within(group)
        .getAllByRole("button")
        .map((choice) => [
          choice.textContent,
          choice.getAttribute("aria-pressed"),
        ]),
    ).toEqual([
      ["Same hours every week", "true"],
      ["Only on chosen dates", "false"],
    ]);
  });

  it("every control is a named tab stop, in reading order", () => {
    const { container } = renderStep();
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "10:00");

    const stops = tabStops(container);
    expect(stops).not.toContain("");
    expect(stops.slice(0, 8)).toEqual([
      "Same hours every week",
      "Only on chosen dates",
      "Open on Monday",
      "Monday start, slot 1",
      "Monday end, slot 1",
      "Remove slot 1 for Monday",
      "Add hours for Monday",
      "Copy Monday's hours to other days",
    ]);
    expect(stops.slice(8)).toEqual([
      "Open on Tuesday",
      "Add hours for Tuesday",
      "Open on Wednesday",
      "Add hours for Wednesday",
      "Open on Thursday",
      "Add hours for Thursday",
      "Open on Friday",
      "Add hours for Friday",
      "Open on Saturday",
      "Add hours for Saturday",
      "Open on Sunday",
      "Add hours for Sunday",
      "Back",
      "Continue",
    ]);
  });

  it("the custom calendar's month buttons and days are named tab stops too", () => {
    freezeNow("2026-01-02T20:00:00.000Z");
    try {
      const { container } = renderStep();
      chooseScheduleType("Only on chosen dates");
      const stops = tabStops(container);
      expect(stops).not.toContain("");
      expect(stops).toEqual(
        expect.arrayContaining([
          "Only on chosen dates",
          "Previous month",
          "Next month",
          "Friday, January 2, 2026",
          "Saturday, January 31, 2026",
        ]),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
