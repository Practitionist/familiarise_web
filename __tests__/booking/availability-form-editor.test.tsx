/**
 * The Availability page mounts the shared hours editor: named controls, typed
 * order and copy as in the wizard, weekly hours in the zone their rows are
 * kept in, custom dates in the device's zone, and each arm saying which.
 */
import * as React from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// An expert whose account and hours are Asia/Kolkata, on a laptop in Los Angeles.
jest.mock("../../hooks/useTimezone", () => ({
  useTimezone: () => ({ timezone: "America/Los_Angeles", isLoading: false }),
}));
jest.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
jest.mock("../../lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
jest.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({
    toast: () => ({
      id: "t",
      dismiss: () => undefined,
      update: () => undefined,
    }),
  }),
}));

import { AvailabilityForm } from "../../app/dashboard/consultant/[consultantId]/(features)/availability/AvailabilityForm";
import type { TConsultantProfile } from "@/types/consultant";
import { consultantSettingsSaveSchema } from "@/schemas/consultant-settings";
import {
  addSlot,
  chooseScheduleType,
  shownTimes,
  stubResizeObserver,
  tabStops,
  typeSlot,
} from "../fixtures/availability-editor";
import {
  jsonResponse,
  ownerRead,
  ownerReadCustom,
} from "../fixtures/consultant-owner-read";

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

beforeAll(stubResizeObserver);

beforeEach(() => {
  saves = [];
  globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init) => {
    const url = String(input);
    if (url.endsWith("/can-switch-schedule")) {
      return jsonResponse(200, { canSwitch: true });
    }
    if ((init?.method ?? "GET") === "GET") {
      return jsonResponse(200, { data: weeklyProfile });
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

async function renderPage(profile: TConsultantProfile) {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <AvailabilityForm consultant={profile} />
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
  return consultantSettingsSaveSchema.parse(saves[0]).availability;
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
      "Schedule type",
      "Add Slot for Monday",
      "Add Slot for Tuesday",
      "Tuesday start, slot 1",
      "Tuesday end, slot 1",
      "Delete slot 1 for Tuesday",
      "Copy these hours to other days (Tuesday)",
      "Add Slot for Wednesday",
      "Add Slot for Thursday",
      "Add Slot for Friday",
      "Add Slot for Saturday",
      "Add Slot for Sunday",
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
    fireEvent.click(
      screen.getByRole("button", {
        name: "Copy these hours to other days (Tuesday)",
      }),
    );
    const panel = screen.getByRole("group", {
      name: "Copy Tuesday's hours to",
    });
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Thursday" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Copy hours" }));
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

  it("switching to custom dates empties the weekly hours on this page", async () => {
    await renderPage(weeklyProfile);
    chooseScheduleType("Custom Schedule");
    expect(screen.getByText(/0 recurring slot\(s\) configured/)).toBeTruthy();
  });
});

describe("custom dates on the Availability page, on a device outside the account's zone", () => {
  it("shows a date on the device's calendar day and clock, and says which zone and why it can differ", async () => {
    await renderPage(customProfile);
    // Tuesday 10:00 in Kolkata is Monday 20:30 in Los Angeles.
    expect(shownTimes("Monday, January 5")).toEqual(["20:30-22:30"]);
    expect(screen.queryByLabelText(/^Tuesday, January 6 start/)).toBeNull();
    expect(screen.getByText(/^Dates and times are in /).textContent).toBe(
      "Dates and times are in America/Los_Angeles, this device's time zone.",
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "Your account's time zone is Asia/Kolkata. Custom dates are shown and typed in America/Los_Angeles, so a date here can fall on a different day in Asia/Kolkata.",
    );
  });

  it("saves an untouched date as the instant it was", async () => {
    await renderPage(customProfile);
    const hours = await savedHours();
    expect(hours?.availabilityWindowsCustom).toEqual([CUSTOM_WINDOW]);
  });

  it("a time typed here is the device's clock time on that date", async () => {
    await renderPage(customProfile);
    typeSlot("Monday, January 5", 1, "09:00", "10:00");
    const hours = await savedHours();
    // 09:00 on 5 January 2099 in Los Angeles.
    expect(hours?.availabilityWindowsCustom).toEqual([
      {
        startsAt: "2099-01-05T17:00:00.000Z",
        endsAt: "2099-01-05T18:00:00.000Z",
      },
    ]);
  });
});
