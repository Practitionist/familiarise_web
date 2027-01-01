/**
 * The Availability page mounts the shared hours editor: named controls, typed
 * order and copy as in the wizard, and both arms shown and typed in the
 * schedule's zone, whatever zone the device is in.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// An expert whose account and hours are Asia/Kolkata, on a laptop in Los Angeles.
vi.mock("../../hooks/useTimezone", () => ({
  useTimezone: () => ({ timezone: "America/Los_Angeles", isLoading: false }),
}));
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
vi.mock("../../lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({
    toast: () => ({
      id: "t",
      dismiss: () => undefined,
      update: () => undefined,
    }),
  }),
}));

import { AvailabilityForm } from "../../app/dashboard/expert/[expertId]/(features)/availability/AvailabilityForm";
import type { TExpertProfile } from "@/types/expert";
import { parseExpertSettingsSave } from "@/schemas/expert-settings";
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
import {
  jsonResponse,
  ownerRead,
  ownerReadCustom,
} from "../fixtures/expert-owner-read";

const DIGEST = "a".repeat(64);
/** Tuesday 10:00 to 12:00, kept in Asia/Kolkata. */
const weeklyProfile = ownerRead(DIGEST, { start: 600, end: 720 });
/** 10:00 to 12:00 on Tuesday 6 January 2099 in Kolkata. */
const CUSTOM_WINDOW = {
  startsAt: "2099-01-06T04:30:00.000Z",
  endsAt: "2099-01-06T06:30:00.000Z",
};
const customProfile = ownerReadCustom(DIGEST, [CUSTOM_WINDOW]);

let saves: unknown[] = [];
/** What the owner read answers after a save. */
let reloaded: TExpertProfile = weeklyProfile;
const alerts = () =>
  screen.queryAllByRole("alert").map((alert) => alert.textContent);

beforeAll(stubResizeObserver);

beforeEach(() => {
  saves = [];
  reloaded = weeklyProfile;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init) => {
    const url = String(input);
    if (url.endsWith("/can-switch-schedule")) {
      return jsonResponse(200, { canSwitch: true });
    }
    if ((init?.method ?? "GET") === "GET") {
      return jsonResponse(200, { data: reloaded });
    }
    if (url.endsWith("?preview=availability")) {
      return jsonResponse(200, {
        preview: { sessions: [], customDatesRemoved: 0 },
      });
    }
    saves.push(JSON.parse(String(init?.body)));
    return jsonResponse(200, { data: { id: "cp-1" } });
  }) as typeof fetch;
});

async function renderPage(profile: TExpertProfile) {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <AvailabilityForm expert={profile} bookings={[]} />
    </QueryClientProvider>,
  );
  // The schedule-switch check answers.
  await act(async () => {});
  return view;
}

/** Saves the form and returns the hours the save carried, parsed by the route's schema. */
async function savedHours() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  });
  expect(saves).toHaveLength(1);
  const sent = parseExpertSettingsSave(saves[0]);
  if (!sent.success) throw sent.error;
  return sent.data.availability;
}

describe("weekly hours on the Availability page", () => {
  it("shows them at the clock times of the zone they are kept in, and says so", async () => {
    await renderPage(weeklyProfile);
    expect(shownTimes("Tuesday")).toEqual(["10:00-12:00"]);
    expect(screen.getByText(/^Times are in /).textContent).toBe(
      "Times are in Asia/Kolkata and follow daylight saving automatically. This is your account's time zone.",
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "You're viewing in America/Los_Angeles; your schedule is in Asia/Kolkata.",
    );
  });

  it("every control is a named tab stop, in reading order", async () => {
    const { container } = await renderPage(weeklyProfile);
    const stops = tabStops(container);
    expect(stops).not.toContain("");
    expect(stops).toEqual([
      "Same hours every week",
      "Only on chosen dates",
      "Show calendar",
      "Open on Monday",
      "Add hours for Monday",
      "Open on Tuesday",
      "Tuesday start, slot 1",
      "Tuesday end, slot 1",
      "Remove slot 1 for Tuesday",
      "Add hours for Tuesday",
      "Copy Tuesday's hours to other days",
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
      "Reset",
      "Save changes",
    ]);
  });

  it("keeps rows in typed order while editing, and saves them in the rows' zone", async () => {
    await renderPage(weeklyProfile);
    addSlot("Tuesday");
    typeSlot("Tuesday", 2, "07:00", "08:00");
    expect(shownTimes("Tuesday")).toEqual(["10:00-12:00", "07:00-08:00"]);

    const hours = await savedHours();
    expect(hours?.weeklyTimezone).toBe("Asia/Kolkata");
    expect(hours?.digest).toBe(DIGEST);
    // 07:00 and 10:00 in Kolkata on the probe date, earliest first.
    expect(hours?.availabilityWindowsWeekly?.map((w) => w.startsAt)).toEqual([
      "1970-01-01T01:30:00.000Z",
      "1970-01-01T04:30:00.000Z",
    ]);
  });

  it("copies a day's hours to the ticked days, and the save carries them", async () => {
    await renderPage(weeklyProfile);
    copyHours("Tuesday", ["Thursday"]);
    expect(shownTimes("Thursday")).toEqual(["10:00-12:00"]);

    const hours = await savedHours();
    expect(
      hours?.availabilityWindowsWeekly?.map((w) => [
        w.dayOfWeekforStartTimeInUTC,
        w.startsAt,
      ]),
    ).toEqual([
      ["TUESDAY", "1970-01-01T04:30:00.000Z"],
      ["THURSDAY", "1970-01-01T04:30:00.000Z"],
    ]);
  });
});

describe("switching schedule type on the Availability page", () => {
  beforeEach(() => freezeNow("2026-01-02T20:00:00.000Z"));
  afterEach(() => vi.useRealTimers());

  const NOT_SAVED =
    'Only the chosen type is saved. The 1 time range under "Same hours every week" is kept while you edit and discarded once your hours are saved.';

  it("keeps the hours of the type being left, and says they will not be saved", async () => {
    await renderPage(weeklyProfile);
    chooseScheduleType("Only on chosen dates");
    expect(screen.getByText(NOT_SAVED)).toBeTruthy();

    chooseScheduleType("Same hours every week");
    expect(shownTimes("Tuesday")).toEqual(["10:00-12:00"]);
    expect(screen.queryByText(/^Only the chosen type is saved/)).toBeNull();
  });

  it("saves only the selected type; after the reload the other type's typed hours are gone", async () => {
    await renderPage(weeklyProfile);
    chooseScheduleType("Only on chosen dates");
    fireEvent.click(
      screen.getByRole("button", { name: "Tuesday, January 6, 2026" }),
    );
    typeSlot("Tuesday, January 6", 1, "10:00", "12:00");
    expect(screen.getByText(NOT_SAVED)).toBeTruthy();
    // 10:00 on 6 January in Kolkata.
    const typed = {
      startsAt: "2026-01-06T04:30:00.000Z",
      endsAt: "2026-01-06T06:30:00.000Z",
    };
    reloaded = ownerReadCustom("b".repeat(64), [typed]);

    const hours = await savedHours();
    expect(hours?.scheduleType).toBe("CUSTOM");
    expect(hours?.availabilityWindowsCustom).toEqual([typed]);
    expect(hours?.availabilityWindowsWeekly).toBeUndefined();

    expect(shownTimes("Tuesday, January 6")).toEqual(["10:00-12:00"]);
    expect(screen.queryByText(NOT_SAVED)).toBeNull();
    chooseScheduleType("Same hours every week");
    expect(shownTimes("Tuesday")).toEqual([]);
  });
});

/** The stored dates are years ahead of the month the calendar opens on. */
const showAllDates = () =>
  fireEvent.click(screen.getByRole("button", { name: /^Show all/ }));

describe("custom dates on the Availability page, on a device outside the account's zone", () => {
  it("shows a stored date under the account zone's day and clock, under the same kind of line as weekly hours", async () => {
    await renderPage(customProfile);
    showAllDates();
    expect(shownTimes("Tuesday, January 6")).toEqual(["10:00-12:00"]);
    expect(screen.queryByLabelText(/^Monday, January 5 start/)).toBeNull();
    expect(screen.getByText(/^Dates and times are in /).textContent).toBe(
      "Dates and times are in Asia/Kolkata. This is your account's time zone.",
    );
    expect(alerts()).toEqual([
      "You're viewing in America/Los_Angeles; your schedule is in Asia/Kolkata.",
    ]);
  });

  it("saves an untouched date as the instant it was", async () => {
    await renderPage(customProfile);
    const hours = await savedHours();
    expect(hours?.availabilityWindowsCustom).toEqual([CUSTOM_WINDOW]);
  });

  it("a time typed here is the account zone's clock time on that date", async () => {
    await renderPage(customProfile);
    showAllDates();
    typeSlot("Tuesday, January 6", 1, "09:00", "10:00");
    const hours = await savedHours();
    // 09:00 on 6 January 2099 in Kolkata.
    expect(hours?.availabilityWindowsCustom).toEqual([
      {
        startsAt: "2099-01-06T03:30:00.000Z",
        endsAt: "2099-01-06T04:30:00.000Z",
      },
    ]);
  });

  it("a Kathmandu account's dates are shown in Kathmandu time, whatever the device", async () => {
    await renderPage(
      ownerReadCustom(DIGEST, [CUSTOM_WINDOW], "Asia/Kathmandu"),
    );
    showAllDates();
    // 04:30 UTC is 10:15 in Kathmandu.
    expect(shownTimes("Tuesday, January 6")).toEqual(["10:15-12:15"]);
    expect(screen.getByText(/^Dates and times are in /).textContent).toBe(
      "Dates and times are in Asia/Kathmandu. This is your account's time zone.",
    );
    const hours = await savedHours();
    expect(hours?.availabilityWindowsCustom).toEqual([CUSTOM_WINDOW]);
  });

  describe("a new row in a Kathmandu schedule", () => {
    /** 14:15 to 16:15 on 6 January 2099 in Kathmandu. */
    const AFTERNOON = {
      startsAt: "2099-01-06T08:30:00.000Z",
      endsAt: "2099-01-06T10:30:00.000Z",
    };
    const DAY = "Tuesday, January 6";

    const openWithNewRow = async () => {
      await renderPage(
        ownerReadCustom(DIGEST, [CUSTOM_WINDOW], "Asia/Kathmandu"),
      );
      showAllDates();
      addSlot(DAY);
    };

    it("moves a time off the half-hour grid to the time that is saved, with the notice", async () => {
      await openWithNewRow();
      typeSlot(DAY, 2, "14:00", "16:00");
      expect(shownTimes(DAY)).toEqual(["10:15-12:15", "14:15-16:15"]);
      expect(
        screen.getByLabelText(`${DAY} start, slot 2`),
      ).toHaveAccessibleDescription(
        "Moved to 14:15–16:15 so it starts on the half-hour booking grid.",
      );
      // The save stores what the inputs show.
      const hours = await savedHours();
      expect(hours?.availabilityWindowsCustom).toEqual([
        CUSTOM_WINDOW,
        AFTERNOON,
      ]);
    });

    it("leaves a time on the half-hour grid as typed, with no notice, and saves it as typed", async () => {
      await openWithNewRow();
      typeSlot(DAY, 2, "14:15", "16:15");
      expect(shownTimes(DAY)).toEqual(["10:15-12:15", "14:15-16:15"]);
      expect(screen.queryByText(/^Moved to /)).toBeNull();
      const hours = await savedHours();
      expect(hours?.availabilityWindowsCustom).toEqual([
        CUSTOM_WINDOW,
        AFTERNOON,
      ]);
    });
  });
});

describe("dates typed while the weekly hours are kept in an older zone", () => {
  // Weekly rows kept in New York, account in Kolkata. Only the rows' zone matters to the editor.
  const keptInNewYork: TExpertProfile = {
    ...weeklyProfile,
    availabilityWindowsWeekly: weeklyProfile.availabilityWindowsWeekly.map(
      (row) => ({ ...row, timezone: "America/New_York" }),
    ),
  };

  beforeEach(() => freezeNow("2026-01-02T20:00:00.000Z"));
  afterEach(() => vi.useRealTimers());

  it("the custom line names both zones before the save; after it the same instants show at the account zone's clock times", async () => {
    await renderPage(keptInNewYork);
    chooseScheduleType("Only on chosen dates");
    expect(screen.getByText(/^Dates and times are in /).textContent).toBe(
      "Dates and times are in America/New_York.",
    );
    expect(alerts()).toEqual([
      "These dates are typed in America/New_York, the zone your weekly hours are kept in; once you save a custom schedule they will show in Asia/Kolkata, at the same moments.",
      "You're viewing in America/Los_Angeles; your schedule is in America/New_York.",
    ]);

    fireEvent.click(
      screen.getByRole("button", { name: "Tuesday, January 6, 2026" }),
    );
    typeSlot("Tuesday, January 6", 1, "10:00", "12:00");
    // 10:00 on 6 January in New York.
    const typed = {
      startsAt: "2026-01-06T15:00:00.000Z",
      endsAt: "2026-01-06T17:00:00.000Z",
    };
    reloaded = ownerReadCustom("b".repeat(64), [typed]);

    const hours = await savedHours();
    expect(hours?.scheduleType).toBe("CUSTOM");
    expect(hours?.availabilityWindowsCustom).toEqual([typed]);

    // Reloaded: no weekly rows are left, so the schedule's zone is the account's.
    expect(shownTimes("Tuesday, January 6")).toEqual(["20:30-22:30"]);
    expect(screen.getByText(/^Dates and times are in /).textContent).toBe(
      "Dates and times are in Asia/Kolkata. This is your account's time zone.",
    );
    expect(alerts()).toEqual([
      "You're viewing in America/Los_Angeles; your schedule is in Asia/Kolkata.",
    ]);
  });
});
