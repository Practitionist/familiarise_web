/**
 * The weekly editor with its calendar: one set of hours, so a typed row is
 * drawn, a drag is a row, a block leads to its row, and the day switch and the
 * calendar button keep what they are told.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import { useAvailabilityEditor } from "@/hooks/scheduling/use-availability-editor";
import type { BookedTime } from "@/utils/schedule/week-calendar";
import {
  addSlot,
  editorProps,
  shownTimes,
  stubResizeObserver,
  typeSlot,
} from "../fixtures/availability-editor";

function Harness({
  bookings = [],
  calendar = true,
}: Readonly<{ bookings?: BookedTime[] | null; calendar?: boolean }>) {
  const editor = useAvailabilityEditor("WEEKLY", "Asia/Kolkata");
  return (
    <AvailabilityEditor
      {...editorProps()}
      scheduleType={editor.scheduleType}
      weeklySlots={editor.weeklySlots}
      customSlots={editor.customSlots}
      onAddSlot={editor.handleAddSlot}
      onUpdateSlot={editor.handleUpdateSlot}
      onDeleteSlot={editor.handleDeleteSlot}
      onCopyDay={editor.handleCopyDay}
      onSetDayOpen={editor.handleSetDayOpen}
      calendar={
        calendar ? { bookings, onAddRange: editor.handleAddRange } : undefined
      }
    />
  );
}

/** jsdom has no PointerEvent, so the fields the calendar reads are set here. */
function pointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup",
  halfHour: number,
  pointerType = "mouse",
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    button: 0,
    clientY: halfHour * 20 + 1,
  });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  Object.defineProperty(event, "pointerId", { value: 1 });
  act(() => {
    target.dispatchEvent(event);
  });
}

const column = (day: string) => screen.getByTestId(`calendar-${day}`);
const block = (name: string) => screen.getByRole("button", { name });
const rows = (day: string) => shownTimes(day);

beforeAll(stubResizeObserver);
afterEach(() => window.localStorage.clear());

const showCalendar = () => {
  const show = screen.queryByRole("button", { name: "Show calendar" });
  if (show) fireEvent.click(show);
};

describe("the calendar and the day rows", () => {
  it("draws typed overnight hours on both days, and says they end the next day", () => {
    render(<Harness />);
    showCalendar();
    addSlot("Friday");
    typeSlot("Friday", 1, "22:00", "02:00");

    expect(block("Friday, 10:00 pm to 2:00 am Saturday")).toBeInTheDocument();
    expect(
      block("Saturday, until 2:00 am, continued from Friday"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Runs overnight, until 2:00 am on Saturday"),
    ).toBeInTheDocument();
    expect(screen.getByText("4 hours a week")).toBeInTheDocument();
  });

  it("turns a drag on a day into a row, and joins a drag that overlaps it", () => {
    render(<Harness />);
    showCalendar();
    pointer(column("monday"), "pointerdown", 20);
    pointer(column("monday"), "pointermove", 23);
    pointer(column("monday"), "pointerup", 23);
    expect(rows("Monday")).toEqual(["10:00-12:00"]);

    pointer(column("monday"), "pointerdown", 25);
    pointer(column("monday"), "pointermove", 23);
    pointer(column("monday"), "pointerup", 23);
    expect(rows("Monday")).toEqual(["10:00-13:00"]);
    // A drag stays on the calendar: only a click on a block goes to its row.
    expect(screen.getByLabelText("Monday start, slot 1")).not.toHaveFocus();
  });

  it("adds nothing on touch, so the calendar can be scrolled", () => {
    render(<Harness />);
    showCalendar();
    pointer(column("monday"), "pointerdown", 20, "touch");
    pointer(column("monday"), "pointerup", 23, "touch");
    expect(rows("Monday")).toEqual([]);
  });

  it("leads from a block, or either half of an overnight one, to its row", () => {
    render(<Harness />);
    showCalendar();
    addSlot("Friday");
    typeSlot("Friday", 1, "22:00", "02:00");

    fireEvent.click(block("Saturday, until 2:00 am, continued from Friday"));
    expect(screen.getByLabelText("Friday start, slot 1")).toHaveFocus();
    expect(block("Friday, 10:00 pm to 2:00 am Saturday")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("marks booked times as text, not as controls", () => {
    render(
      <Harness
        bookings={[
          {
            id: "o-1",
            title: "Career chat",
            // Monday 10:00 in Kolkata.
            startsAt: "2026-12-28T04:30:00.000Z",
            endsAt: "2026-12-28T05:00:00.000Z",
          },
        ]}
      />,
    );
    showCalendar();
    expect(screen.getByText("Career chat")).toBeInTheDocument();
    expect(
      screen.getByText(", booked Monday, 10:00 am to 10:30 am"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Career chat/ })).toBeNull();
  });

  it("says when the booked times could not be read", () => {
    render(<Harness bookings={null} />);
    showCalendar();
    expect(
      screen.getByText("Booked times could not be loaded."),
    ).toBeInTheDocument();
  });
});

describe("the calendar button", () => {
  it("hides and shows the calendar, and remembers the choice on this device", () => {
    const { unmount } = render(<Harness />);
    showCalendar();
    fireEvent.click(screen.getByRole("button", { name: "Hide calendar" }));
    expect(screen.queryByTestId("calendar-monday")).toBeNull();
    unmount();

    render(<Harness />);
    expect(screen.queryByTestId("calendar-monday")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show calendar" }));
    expect(column("monday")).toBeInTheDocument();
  });

  it("is not there without a calendar, as at sign-up", () => {
    render(<Harness calendar={false} />);
    expect(
      screen.queryByRole("button", { name: /calendar$/ }),
    ).not.toBeInTheDocument();
  });
});

describe("the day switch", () => {
  const open = (day: string) =>
    screen.getByRole("switch", { name: `Open on ${day}` });

  it("closes a day and gives its hours back when opened again", () => {
    render(<Harness />);
    expect(open("Monday")).not.toBeChecked();
    fireEvent.click(open("Monday"));
    typeSlot("Monday", 1, "09:00", "10:00");

    fireEvent.click(open("Monday"));
    expect(rows("Monday")).toEqual([]);
    fireEvent.click(open("Monday"));
    expect(rows("Monday")).toEqual(["09:00-10:00"]);
  });
});
