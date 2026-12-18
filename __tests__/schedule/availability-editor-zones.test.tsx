/**
 * The hours editor says which zone each arm's times are in: weekly hours in
 * the zone they are kept in, custom dates in the zone they are typed in, and
 * what that means when the expert's account zone is another one.
 */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import { editorProps } from "../fixtures/availability-editor";

const CUSTOM_LINE = /^Dates and times are in /;
const WEEKLY_LINE = /^Times are in /;

describe("the custom arm's zone line", () => {
  it("names the device zone the dates are typed in", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          customTimezone: "Asia/Kolkata",
        })}
      />,
    );
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in Asia/Kolkata, this device's time zone.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(WEEKLY_LINE)).toBeNull();
  });

  it("says a date can fall on another day when the account zone differs", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          customTimezone: "America/Los_Angeles",
          browserTimezone: "America/Los_Angeles",
          profileTimezone: "Asia/Kolkata",
        })}
      />,
    );
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in America/Los_Angeles, this device's time zone.",
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "Your account's time zone is Asia/Kolkata. Custom dates are shown and typed in America/Los_Angeles, so a date here can fall on a different day in Asia/Kolkata.",
    );
  });

  it("names a quarter-hour-offset zone like any other", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          customTimezone: "Asia/Kathmandu",
          browserTimezone: "Asia/Kathmandu",
          profileTimezone: "Asia/Kathmandu",
        })}
      />,
    );
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in Asia/Kathmandu, this device's time zone.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not call the UTC stand-in the device's zone", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          customTimezone: "UTC",
          browserTimezone: null,
          profileTimezone: null,
        })}
      />,
    );
    expect(screen.getByText(CUSTOM_LINE).textContent).toBe(
      "Dates and times are in UTC.",
    );
  });
});

describe("the weekly arm's zone line", () => {
  it("names the zone the weekly hours are kept in, and says it is the account's when the device is elsewhere", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          weeklyTimezone: "Asia/Kolkata",
          customTimezone: "America/Los_Angeles",
          browserTimezone: "America/Los_Angeles",
        })}
      />,
    );
    expect(screen.getByText(WEEKLY_LINE).textContent).toBe(
      "Times are in Asia/Kolkata and follow daylight saving automatically. This is your account's time zone.",
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "You're viewing in America/Los_Angeles; your schedule is in Asia/Kolkata.",
    );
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
          weeklyTimezone: "America/New_York",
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
