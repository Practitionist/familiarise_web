/**
 * The hours editor's state, apart from any page: an edit snaps onto the
 * half-hour grid in the arm's own zone and is validated against its day, rows
 * keep the order they were typed in, and installing a whole schedule forgets
 * earlier edits.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { useAvailabilityEditor } from "@/hooks/scheduling/use-availability-editor";

const row = (startTime: string, endTime: string) => ({
  startTime,
  endTime,
  isValid: true,
});

function renderEditor(timezone = "Asia/Kolkata") {
  return renderHook((zone: string) => useAvailabilityEditor("WEEKLY", zone), {
    initialProps: timezone,
  });
}

type Editor = ReturnType<typeof renderEditor>;

const type = (
  editor: Editor,
  day: string,
  index: number,
  startTime: string,
  endTime: string,
) => {
  act(() =>
    editor.result.current.handleUpdateSlot(day, index, "startTime", startTime),
  );
  act(() =>
    editor.result.current.handleUpdateSlot(day, index, "endTime", endTime),
  );
};

describe("useAvailabilityEditor", () => {
  it("starts empty on the schedule type it is given, with no edits", () => {
    const editor = renderEditor();
    expect(editor.result.current).toMatchObject({
      scheduleType: "WEEKLY",
      weeklySlots: {},
      customSlots: {},
      activeSlots: {},
    });
    expect(editor.result.current.hasEdits()).toBe(false);
  });

  it("adds an empty row, then validates it once both times are typed", () => {
    const editor = renderEditor();
    act(() => editor.result.current.handleAddSlot("monday"));
    expect(editor.result.current.weeklySlots.monday).toEqual([
      { startTime: "", endTime: "", isValid: false },
    ]);
    expect(editor.result.current.hasEdits()).toBe(true);

    type(editor, "monday", 0, "09:00", "10:00");

    expect(editor.result.current.weeklySlots.monday[0]).toMatchObject({
      startTime: "09:00",
      endTime: "10:00",
      isValid: true,
    });
  });

  it("keeps rows in the order they were typed, not sorted by start", () => {
    const editor = renderEditor();
    act(() => editor.result.current.handleAddSlot("monday"));
    type(editor, "monday", 0, "14:00", "15:00");
    act(() => editor.result.current.handleAddSlot("monday"));
    type(editor, "monday", 1, "09:00", "10:00");

    expect(
      editor.result.current.weeklySlots.monday.map((slot) => slot.startTime),
    ).toEqual(["14:00", "09:00"]);
  });

  it("marks a row that overlaps another on its day", () => {
    const editor = renderEditor();
    act(() =>
      editor.result.current.install({
        scheduleType: "WEEKLY",
        weeklySlots: { monday: [row("09:00", "11:00")] },
        customSlots: {},
      }),
    );
    act(() => editor.result.current.handleAddSlot("monday"));
    type(editor, "monday", 1, "10:00", "12:00");

    const typed = editor.result.current.weeklySlots.monday[1];
    expect(typed.isValid).toBe(false);
    expect(typed.errorMessage).toBeTruthy();
  });

  it("accepts an overnight window on the day it starts", () => {
    const editor = renderEditor();
    act(() => editor.result.current.handleAddSlot("friday"));
    type(editor, "friday", 0, "22:00", "02:00");

    expect(editor.result.current.weeklySlots.friday[0]).toMatchObject({
      startTime: "22:00",
      endTime: "02:00",
      isValid: true,
    });
  });

  // Eucla is +08:45 in every era; Kathmandu was +05:30 on the 1970 probe date.
  it("snaps a weekly time in a quarter-hour-offset zone and says so", () => {
    const editor = renderEditor("Australia/Eucla");
    act(() => editor.result.current.handleAddSlot("monday"));
    type(editor, "monday", 0, "09:00", "10:00");

    expect(editor.result.current.weeklySlots.monday[0]).toMatchObject({
      startTime: "09:15",
      endTime: "10:15",
      isValid: true,
      snapNotice:
        "Moved to 09:15–10:15 so it starts on the half-hour booking grid.",
    });
  });

  it("snaps a custom date's time in the same zone as the weekly hours", () => {
    const editor = renderEditor("Australia/Eucla");
    act(() => editor.result.current.changeScheduleType("CUSTOM"));
    act(() =>
      editor.result.current.handleToggleCustomDate("2026-03-10", false),
    );
    type(editor, "2026-03-10", 0, "09:00", "10:00");

    expect(editor.result.current.customSlots["2026-03-10"][0]).toMatchObject({
      startTime: "09:15",
      endTime: "10:15",
    });
  });

  describe("a schedule in Asia/Kathmandu, where the offset has changed since the probe date", () => {
    const openCustomDate = (editor: Editor, date: string) => {
      act(() => editor.result.current.changeScheduleType("CUSTOM"));
      act(() => editor.result.current.handleToggleCustomDate(date, false));
    };

    it("moves a custom date's off-grid time to the time that is saved, and says so", () => {
      const editor = renderEditor("Asia/Kathmandu");
      openCustomDate(editor, "2026-03-10");
      type(editor, "2026-03-10", 0, "10:00", "12:00");

      expect(editor.result.current.customSlots["2026-03-10"][0]).toMatchObject({
        startTime: "10:15",
        endTime: "12:15",
        isValid: true,
        snapNotice:
          "Moved to 10:15–12:15 so it starts on the half-hour booking grid.",
      });
    });

    it("leaves a custom date's on-grid time as typed, with no notice", () => {
      const editor = renderEditor("Asia/Kathmandu");
      openCustomDate(editor, "2026-03-10");
      type(editor, "2026-03-10", 0, "10:15", "12:15");

      const typed = editor.result.current.customSlots["2026-03-10"][0];
      expect(typed).toMatchObject({
        startTime: "10:15",
        endTime: "12:15",
        isValid: true,
      });
      expect(typed.snapNotice).toBeUndefined();
    });

    it("still snaps weekly hours on the probe date", () => {
      const editor = renderEditor("Asia/Kathmandu");
      act(() => editor.result.current.handleAddSlot("monday"));
      type(editor, "monday", 0, "10:00", "12:00");

      const typed = editor.result.current.weeklySlots.monday[0];
      expect(typed).toMatchObject({ startTime: "10:00", endTime: "12:00" });
      expect(typed.snapNotice).toBeUndefined();
    });
  });

  it("a custom date in a half-hour zone snaps as it always did", () => {
    const editor = renderEditor("Asia/Kolkata");
    act(() => editor.result.current.changeScheduleType("CUSTOM"));
    act(() =>
      editor.result.current.handleToggleCustomDate("2026-03-10", false),
    );
    type(editor, "2026-03-10", 0, "10:00", "12:00");
    expect(editor.result.current.customSlots["2026-03-10"][0]).toMatchObject({
      startTime: "10:00",
      endTime: "12:00",
      snapNotice: undefined,
    });

    act(() =>
      editor.result.current.handleToggleCustomDate("2026-03-11", false),
    );
    type(editor, "2026-03-11", 0, "15:15", "16:15");
    expect(editor.result.current.customSlots["2026-03-11"][0]).toMatchObject({
      startTime: "15:30",
      endTime: "16:30",
      snapNotice:
        "Moved to 15:30–16:30 so it starts on the half-hour booking grid.",
    });
  });

  it("deletes a row, and drops the day when its last row goes", () => {
    const editor = renderEditor();
    act(() =>
      editor.result.current.install({
        scheduleType: "WEEKLY",
        weeklySlots: { monday: [row("09:00", "10:00"), row("11:00", "12:00")] },
        customSlots: {},
      }),
    );
    act(() => editor.result.current.handleDeleteSlot("monday", 0));
    expect(editor.result.current.weeklySlots.monday).toEqual([
      row("11:00", "12:00"),
    ]);
    act(() => editor.result.current.handleDeleteSlot("monday", 0));
    expect(editor.result.current.weeklySlots).toEqual({});
  });

  it("copies a day's hours onto chosen days, replacing theirs, and counts as an edit", () => {
    const editor = renderEditor();
    act(() =>
      editor.result.current.install({
        scheduleType: "WEEKLY",
        weeklySlots: {
          monday: [row("09:00", "12:00"), row("22:00", "02:00")],
          tuesday: [row("06:00", "07:00")],
        },
        customSlots: {},
      }),
    );
    act(() =>
      editor.result.current.handleCopyDay("monday", ["tuesday", "sunday"]),
    );

    const { weeklySlots } = editor.result.current;
    expect(weeklySlots.tuesday).toEqual(weeklySlots.sunday);
    expect(weeklySlots.tuesday).toEqual([
      row("09:00", "12:00"),
      row("22:00", "02:00"),
    ]);
    expect(editor.result.current.hasEdits()).toBe(true);
  });

  it("adds a custom date with one empty row and removes it again", () => {
    const editor = renderEditor();
    act(() => editor.result.current.changeScheduleType("CUSTOM"));
    act(() =>
      editor.result.current.handleToggleCustomDate("2026-03-10", false),
    );
    expect(editor.result.current.activeSlots).toEqual({
      "2026-03-10": [{ startTime: "", endTime: "", isValid: false }],
    });
    act(() => editor.result.current.handleToggleCustomDate("2026-03-10", true));
    expect(editor.result.current.customSlots).toEqual({});
  });

  it("a schedule-type change keeps both arms' rows, there and back", () => {
    const editor = renderEditor();
    act(() =>
      editor.result.current.install({
        scheduleType: "WEEKLY",
        weeklySlots: { monday: [row("09:00", "10:00")] },
        customSlots: {},
      }),
    );
    act(() => editor.result.current.changeScheduleType("CUSTOM"));
    expect(editor.result.current.scheduleType).toBe("CUSTOM");
    expect(editor.result.current.weeklySlots.monday).toHaveLength(1);
    expect(editor.result.current.hasEdits()).toBe(true);

    act(() =>
      editor.result.current.handleToggleCustomDate("2026-03-10", false),
    );
    act(() => editor.result.current.changeScheduleType("WEEKLY"));
    expect(editor.result.current.activeSlots).toEqual({
      monday: [row("09:00", "10:00")],
    });
    expect(Object.keys(editor.result.current.customSlots)).toEqual([
      "2026-03-10",
    ]);
  });

  it("installing a whole schedule replaces the rows and forgets earlier edits", () => {
    const editor = renderEditor();
    act(() => editor.result.current.handleAddSlot("monday"));
    expect(editor.result.current.hasEdits()).toBe(true);

    act(() =>
      editor.result.current.install({
        scheduleType: "CUSTOM",
        weeklySlots: {},
        customSlots: { "2026-03-10": [row("09:00", "10:00")] },
      }),
    );

    expect(editor.result.current).toMatchObject({
      scheduleType: "CUSTOM",
      weeklySlots: {},
      activeSlots: { "2026-03-10": [row("09:00", "10:00")] },
    });
    expect(editor.result.current.hasEdits()).toBe(false);
  });

  describe("today and the calendar month, in the schedule's zone", () => {
    afterEach(() => vi.useRealTimers());

    it("names today in the zone it is given, not this process's", () => {
      vi.useFakeTimers().setSystemTime(new Date("2026-01-05T20:00:00.000Z"));
      expect(renderEditor("Asia/Kolkata").result.current.customTodayKey).toBe(
        "2026-01-06",
      );
      expect(
        renderEditor("America/Los_Angeles").result.current.customTodayKey,
      ).toBe("2026-01-05");
    });

    it("opens the calendar on the zone's month when the zones are either side of a month end", () => {
      // 00:30 on 1 February in Kolkata; 11:00 on 31 January in Los Angeles.
      vi.useFakeTimers().setSystemTime(new Date("2026-01-31T19:00:00.000Z"));
      expect(renderEditor("Asia/Kolkata").result.current.calendarMonth).toEqual(
        { year: 2026, month: 2 },
      );
      expect(
        renderEditor("America/Los_Angeles").result.current.calendarMonth,
      ).toEqual({ year: 2026, month: 1 });
    });

    it("steps the month back and forward across a year end", () => {
      vi.useFakeTimers().setSystemTime(new Date("2026-01-15T06:00:00.000Z"));
      const editor = renderEditor();
      act(() => editor.result.current.handlePrevMonth());
      expect(editor.result.current.calendarMonth).toEqual({
        year: 2025,
        month: 12,
      });
      act(() => editor.result.current.handleNextMonth());
      act(() => editor.result.current.handleNextMonth());
      expect(editor.result.current.calendarMonth).toEqual({
        year: 2026,
        month: 2,
      });
    });
  });
});
