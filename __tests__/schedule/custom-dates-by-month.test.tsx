/**
 * A season of custom dates: the list follows the calendar's month, shows every
 * date on request, never hides a date that blocks the save, and has no scroll
 * area of its own. The page's save bar stays pinned.
 */
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import type { SlotsType } from "@/utils/schedule/types";

const open = [{ startTime: "10:00", endTime: "12:00", isValid: true }];
const season = (): SlotsType =>
  Object.fromEntries(
    ["2026-11", "2026-12", "2027-01"].flatMap((month) =>
      Array.from({ length: 16 }, (_, i) => [
        `${month}-${String(i + 1).padStart(2, "0")}`,
        open,
      ]),
    ),
  );

function editor(customSlots: SlotsType, month = 11) {
  const noop = () => undefined;
  return (
    <AvailabilityEditor
      scheduleType="CUSTOM"
      onScheduleTypeChange={noop}
      weeklySlots={{}}
      customSlots={customSlots}
      customTodayKey="2026-11-01"
      calendarMonth={{ year: 2026, month }}
      onPrevMonth={noop}
      onNextMonth={noop}
      onToggleCustomDate={noop}
      onAddSlot={noop}
      onUpdateSlot={noop}
      onDeleteSlot={noop}
      onCopyDay={noop}
      onSetDayOpen={noop}
      timezone="Asia/Kolkata"
      profileTimezone="Asia/Kolkata"
      browserTimezone="Asia/Kolkata"
    />
  );
}
const listed = () =>
  screen
    .getAllByText(/^\w+day, \w+ \d+$/)
    .map((label) => (label.textContent ?? "").split(", ")[1]);

it("lists the shown month's dates, follows the calendar, and shows all on request", () => {
  const slots = season();
  const { container, rerender } = render(editor(slots));
  expect(listed()).toHaveLength(16);
  expect(listed()[0]).toBe("November 1");
  expect(screen.getByText(/16 of 48 dates/)).toBeInTheDocument();
  expect(container.querySelector('[class*="overflow-y-auto"]')).toBeNull();

  rerender(editor(slots, 12));
  expect(listed()[0]).toBe("December 1");

  fireEvent.click(screen.getByRole("button", { name: "Show all 48 dates" }));
  expect(listed()).toHaveLength(48);
  fireEvent.click(screen.getByRole("button", { name: "Show December only" }));
  expect(listed()).toHaveLength(16);
});

it("says so when the shown month has none of the dates", () => {
  render(editor({ "2027-01-05": open }));
  expect(screen.getByText(/No dates in November 2026/)).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Show all 1 date" }),
  ).toBeInTheDocument();
});

it("keeps a date with a problem in the list whatever month is shown", () => {
  render(
    editor({
      "2026-11-05": open,
      "2027-01-09": [{ startTime: "12:00", endTime: "12:00", isValid: false }],
    }),
  );
  expect(listed()).toEqual(["November 5", "January 9"]);
});

it("pins the save bar and says whether anything is unsaved", () => {
  const { rerender } = render(
    <SettingsSaveBar isSaving={false} onReset={vi.fn()} pinned unsaved />,
  );
  const bar = () =>
    screen.getByRole("button", { name: "Save changes" }).parentElement;
  expect(bar()).toHaveClass("sticky", "bottom-0");
  expect(screen.getByText("You have unsaved changes")).toBeInTheDocument();
  rerender(<SettingsSaveBar isSaving={false} onReset={vi.fn()} pinned />);
  expect(bar()).toHaveClass("sticky");
  expect(screen.queryByText("You have unsaved changes")).toBeNull();
});
