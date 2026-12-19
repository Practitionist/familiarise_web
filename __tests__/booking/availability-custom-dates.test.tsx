/**
 * The Availability editor's custom dates: a day that is wholly over in the
 * editing zone cannot be added, a save the server refused over one window
 * names that window by its date and time, and a custom schedule with no
 * upcoming date says so.
 */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { AvailabilitySection } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/sections/AvailabilitySection";
import {
  customDateKey,
  customWindowRefusalMessage,
} from "@/app/dashboard/consultant/[consultantId]/(features)/settings/settings";
import { ApiResponseError } from "@/lib/fetch-helpers";
import type { SlotsType } from "@/utils/schedule/types";

describe("customDateKey", () => {
  it("is the calendar day of the instant in the given zone", () => {
    const instant = new Date("2026-01-05T20:00:00.000Z");
    expect(customDateKey(instant, "Asia/Kolkata")).toBe("2026-01-06");
    expect(customDateKey(instant, "America/Los_Angeles")).toBe("2026-01-05");
    expect(customDateKey(instant, "UTC")).toBe("2026-01-05");
  });
});

describe("customWindowRefusalMessage", () => {
  // 10:00 to 12:00 and 18:00 to 19:00 on Tuesday 6 January 2026 in Kolkata.
  const submitted = [
    {
      startsAt: "2026-01-06T04:30:00.000Z",
      endsAt: "2026-01-06T06:30:00.000Z",
    },
    {
      startsAt: "2026-01-06T12:30:00.000Z",
      endsAt: "2026-01-06T13:30:00.000Z",
    },
  ];
  const refused = (body: Record<string, unknown>) =>
    new ApiResponseError(String(body.error), {
      status: 400,
      code: typeof body.code === "string" ? body.code : undefined,
      fromServerBody: true,
      body,
    });

  it("names a window that has ended by its date and time, not its place in the list", () => {
    const message = customWindowRefusalMessage(
      refused({
        error: "Window 2 has already ended",
        code: "PAST",
        index: 1,
      }),
      submitted,
      "Asia/Kolkata",
    );
    expect(message).toBe(
      "Tuesday, January 6, 18:00 to 19:00 has already ended. Remove it or pick a later time.",
    );
  });

  it("shows the window in the zone it is given", () => {
    const message = customWindowRefusalMessage(
      refused({ error: "Window 1 has already ended", code: "PAST", index: 0 }),
      submitted,
      "America/Los_Angeles",
    );
    expect(message).toBe(
      "Monday, January 5, 20:30 to 22:30 has already ended. Remove it or pick a later time.",
    );
  });

  it("puts the window's date and time in front of any other per-window reason", () => {
    const message = customWindowRefusalMessage(
      refused({
        error: "Window 1: start must be before end",
        code: "ORDER",
        index: 0,
      }),
      submitted,
      "Asia/Kolkata",
    );
    expect(message).toBe(
      "Tuesday, January 6, 10:00 to 12:00: start must be before end",
    );
  });

  it("names the overlapping window without the list positions", () => {
    const message = customWindowRefusalMessage(
      refused({ error: "Windows 1 and 2 overlap", code: "OVERLAP", index: 1 }),
      submitted,
      "Asia/Kolkata",
    );
    expect(message).toBe(
      "Tuesday, January 6, 18:00 to 19:00 overlaps another time on your list.",
    );
  });

  it("is null for a refusal that names no submitted window", () => {
    const empty = refused({
      error: "Add at least one availability window",
      code: "EMPTY",
    });
    expect(customWindowRefusalMessage(empty, submitted, "UTC")).toBeNull();
    const beyond = refused({ error: "Window 9 x", code: "PAST", index: 8 });
    expect(customWindowRefusalMessage(beyond, submitted, "UTC")).toBeNull();
    expect(
      customWindowRefusalMessage(new Error("offline"), submitted, "UTC"),
    ).toBeNull();
    expect(
      customWindowRefusalMessage(
        refused({
          error: "Window 1 has already ended",
          code: "PAST",
          index: 0,
        }),
        undefined,
        "UTC",
      ),
    ).toBeNull();
  });
});

describe("the custom-date calendar", () => {
  const TODAY = "2026-11-19";
  const NO_UPCOMING =
    "You have no upcoming dates. Add dates so learners can book you.";
  const noop = () => undefined;
  const slot = [{ startTime: "10:00", endTime: "12:00", isValid: true }];

  function renderSection(
    customSlots: SlotsType,
    scheduleType: "CUSTOM" | "WEEKLY" = "CUSTOM",
  ) {
    const onToggleCustomDate = jest.fn();
    render(
      <AvailabilitySection
        scheduleType={scheduleType}
        canSwitchSchedule
        scheduleSwitchBlockedReason={null}
        onScheduleTypeChange={noop}
        weeklySlots={{}}
        customSlots={customSlots}
        customTodayKey={TODAY}
        currentDate={new Date(2026, 10, 1)}
        onPrevMonth={noop}
        onNextMonth={noop}
        onToggleCustomDate={onToggleCustomDate}
        onAddSlot={noop}
        onUpdateSlot={noop}
        onDeleteSlot={noop}
        weeklyTimezone="Asia/Kolkata"
        profileTimezone="Asia/Kolkata"
        browserTimezone="Asia/Kolkata"
      />,
    );
    return onToggleCustomDate;
  }
  const day = (name: RegExp) => screen.getByRole("button", { name });

  it("does not add a day that is wholly over, and says the day is in the past", () => {
    const onToggle = renderSection({});
    const yesterday = day(/^Wednesday, November 18, 2026/);
    expect(yesterday.getAttribute("aria-disabled")).toBe("true");
    expect(yesterday.getAttribute("aria-label")).toBe(
      "Wednesday, November 18, 2026, in the past",
    );
    fireEvent.click(yesterday);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("adds today and any later day", () => {
    const onToggle = renderSection({});
    const today = day(/^Thursday, November 19, 2026$/);
    expect(today.getAttribute("aria-disabled")).toBeNull();
    expect(today.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(today);
    fireEvent.click(day(/^Monday, November 30, 2026$/));
    expect(onToggle.mock.calls).toEqual([
      ["2026-11-19", false],
      ["2026-11-30", false],
    ]);
  });

  it("marks a chosen day as pressed, and lets a chosen past day be removed", () => {
    const onToggle = renderSection({
      "2026-11-17": slot,
      "2026-11-25": slot,
    });
    const past = day(/^Tuesday, November 17, 2026$/);
    expect(past.getAttribute("aria-pressed")).toBe("true");
    expect(past.getAttribute("aria-disabled")).toBeNull();
    expect(
      day(/^Wednesday, November 25, 2026$/).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(past);
    expect(onToggle).toHaveBeenCalledWith("2026-11-17", true);
  });

  it("says so when a custom schedule has no date left that has not ended", () => {
    renderSection({});
    expect(screen.getByText(NO_UPCOMING)).toBeTruthy();
  });

  it("says so when every date on the list is on a day that is over", () => {
    renderSection({ "2026-11-17": slot });
    expect(screen.getByText(NO_UPCOMING)).toBeTruthy();
  });

  it("stays quiet while a date today or later is on the list", () => {
    renderSection({ "2026-11-17": slot, "2026-11-19": slot });
    expect(screen.queryByText(NO_UPCOMING)).toBeNull();
  });

  it("stays quiet for a weekly schedule", () => {
    renderSection({}, "WEEKLY");
    expect(screen.queryByText(NO_UPCOMING)).toBeNull();
  });
});
