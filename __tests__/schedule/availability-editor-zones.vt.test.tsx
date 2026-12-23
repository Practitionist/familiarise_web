/**
 * The hours editor types both arms in one zone, the schedule's, and each arm
 * names it: weekly hours as wall-clock times that follow daylight saving,
 * custom dates as dates and times. Both say when this device is elsewhere.
 */
import { describe, expect, it } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import { editorProps } from "../fixtures/availability-editor.vt";

const CUSTOM_LINE = /^Dates and times are in /;
const WEEKLY_LINE = /^Times are in /;
const alerts = () =>
  screen.queryAllByRole("alert").map((alert) => alert.textContent);

describe("the custom arm's zone line", () => {
  it("names the schedule's zone, with nothing more when the device is in it", () => {
    render(<AvailabilityEditor {...editorProps({ scheduleType: "CUSTOM" })} />);
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in Asia/Kolkata.",
    );
    expect(alerts()).toEqual([]);
    expect(screen.queryByText(WEEKLY_LINE)).toBeNull();
  });

  it("says it is the account's zone, and where this device is, when the device is elsewhere", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          browserTimezone: "America/Los_Angeles",
        })}
      />,
    );
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in Asia/Kolkata. This is your account's time zone.",
    );
    expect(alerts()).toEqual([
      "You're viewing in America/Los_Angeles; your schedule is in Asia/Kolkata.",
    ]);
  });

  it("names a quarter-hour-offset zone like any other", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          timezone: "Asia/Kathmandu",
          profileTimezone: "Asia/Kathmandu",
          browserTimezone: "Asia/Kathmandu",
        })}
      />,
    );
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in Asia/Kathmandu.",
    );
    expect(alerts()).toEqual([]);
  });

  it("does not call a zone the account's when the account has none", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          timezone: "UTC",
          profileTimezone: null,
          browserTimezone: null,
        })}
      />,
    );
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in UTC.",
    );
    expect(alerts()).toEqual([]);
  });

  it("says, before the save, when a custom save will move the dates to another zone", () => {
    // Weekly rows kept in New York; a custom save removes them, and the account is Kolkata.
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          timezone: "America/New_York",
          profileTimezone: "Asia/Kolkata",
          browserTimezone: "Asia/Kolkata",
        })}
      />,
    );
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in America/New_York.",
    );
    expect(alerts()).toEqual([
      "These dates are typed in America/New_York, the zone your weekly hours are kept in; once you save a custom schedule they will show in Asia/Kolkata, at the same moments.",
      "You're viewing in Asia/Kolkata; your schedule is in America/New_York.",
    ]);
  });
});

describe("the weekly arm's zone line", () => {
  it("names the schedule's zone, and says it is the account's when the device is elsewhere", () => {
    render(
      <AvailabilityEditor
        {...editorProps({ browserTimezone: "America/Los_Angeles" })}
      />,
    );
    expect(screen.getByText(WEEKLY_LINE).textContent).toBe(
      "Times are in Asia/Kolkata and follow daylight saving automatically. This is your account's time zone.",
    );
    expect(alerts()).toEqual([
      "You're viewing in America/Los_Angeles; your schedule is in Asia/Kolkata.",
    ]);
    expect(screen.queryByText(CUSTOM_LINE)).toBeNull();
  });

  it("does not call the zone the account's when the device is in it too, or the account has none", () => {
    const { rerender } = render(<AvailabilityEditor {...editorProps()} />);
    const plain =
      "Times are in Asia/Kolkata and follow daylight saving automatically.";
    expect(screen.getByText(WEEKLY_LINE).textContent).toBe(plain);

    rerender(
      <AvailabilityEditor
        {...editorProps({
          profileTimezone: null,
          browserTimezone: "America/Los_Angeles",
        })}
      />,
    );
    expect(screen.getByText(WEEKLY_LINE).textContent).toBe(plain);
  });

  it("does not call hours kept in an older zone the account's", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          timezone: "America/New_York",
          profileTimezone: "Asia/Kolkata",
          browserTimezone: "Asia/Kolkata",
        })}
      />,
    );
    expect(screen.getByText(WEEKLY_LINE).textContent).toBe(
      "Times are in America/New_York and follow daylight saving automatically.",
    );
    expect(
      screen.getByText("Weekly hours kept in America/New_York"),
    ).toBeTruthy();
  });
});

describe("the custom-date calendar", () => {
  it("draws the month it is given whatever zone this process runs in", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          calendarMonth: { year: 2026, month: 3 },
          customTodayKey: "2026-03-08",
          customSlots: {
            "2026-03-08": [
              { startTime: "09:00", endTime: "11:00", isValid: true },
            ],
          },
        })}
      />,
    );
    expect(screen.getByText("March 2026")).toBeTruthy();
    // 1 March 2026 is a Sunday: no blank cell before it, and 31 days.
    const days = screen.getAllByRole("button", { name: /, 2026/ });
    expect(days).toHaveLength(31);
    expect(days[0].getAttribute("aria-label")).toBe(
      "Sunday, March 1, 2026, in the past",
    );
    expect(days[7].getAttribute("aria-label")).toBe("Sunday, March 8, 2026");
    expect(days[7].getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("Sunday, March 8 start, slot 1")).toHaveValue(
      "09:00",
    );
  });
});
