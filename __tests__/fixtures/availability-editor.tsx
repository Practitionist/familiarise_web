/**
 * What the hours editor's component tests share, in either mount: its props
 * with every handler a mock, and the ways a test types, reads and checks rows.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import type { AvailabilityEditorProps } from "@/components/schedule/AvailabilityEditor";

export const editorHandlers = () => ({
  onScheduleTypeChange: jest.fn(),
  onPrevMonth: jest.fn(),
  onNextMonth: jest.fn(),
  onToggleCustomDate: jest.fn(),
  onAddSlot: jest.fn(),
  onUpdateSlot: jest.fn(),
  onDeleteSlot: jest.fn(),
  onCopyDay: jest.fn(),
});

export function editorProps(
  overrides: Partial<AvailabilityEditorProps> = {},
): AvailabilityEditorProps {
  return {
    scheduleType: "WEEKLY",
    weeklySlots: {},
    customSlots: {},
    customTodayKey: "2026-11-19",
    currentDate: new Date(2026, 10, 1),
    weeklyTimezone: "Asia/Kolkata",
    customTimezone: "Asia/Kolkata",
    profileTimezone: "Asia/Kolkata",
    browserTimezone: "Asia/Kolkata",
    ...editorHandlers(),
    ...overrides,
  };
}

/** A valid row as the editor holds it. */
export const validRow = (startTime: string, endTime: string) => ({
  startTime,
  endTime,
  isValid: true,
});

/** Presses a weekly day's or a custom date's "Add Slot". */
export const addSlot = (day: string) =>
  fireEvent.click(screen.getByRole("button", { name: `Add Slot for ${day}` }));

/** Types both times of one row into its labelled inputs. */
export function typeSlot(day: string, n: number, start: string, end: string) {
  fireEvent.change(screen.getByLabelText(`${day} start, slot ${n}`), {
    target: { value: start },
  });
  fireEvent.change(screen.getByLabelText(`${day} end, slot ${n}`), {
    target: { value: end },
  });
}

/** A day's rows as the inputs show them, top to bottom: "09:00-10:00". */
export const shownTimes = (day: string): string[] =>
  screen
    .queryAllByLabelText(new RegExp(`^${day} start, slot \\d+$`))
    .map((start, index) => {
      const end = screen.getByLabelText(`${day} end, slot ${index + 1}`);
      return `${inputValue(start)}-${inputValue(end)}`;
    });

const inputValue = (element: HTMLElement) =>
  element instanceof HTMLInputElement ? element.value : "";

/** Copies one weekly day's hours to the named days through its copy panel. */
export function copyHours(day: string, toDays: string[]) {
  fireEvent.click(
    screen.getByRole("button", {
      name: `Copy these hours to other days (${day})`,
    }),
  );
  const panel = screen.getByRole("group", { name: `Copy ${day}'s hours to` });
  for (const name of toDays) {
    fireEvent.click(within(panel).getByRole("checkbox", { name }));
  }
  fireEvent.click(within(panel).getByRole("button", { name: "Copy hours" }));
}

/** Chooses a schedule type by its radio. */
export const chooseScheduleType = (
  name: "Weekly Recurring" | "Custom Schedule",
) =>
  fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${name}`) }));

/**
 * The accessible name of every control a Tab press stops on under `root`, in
 * order. An unnamed control shows as "", and a control that is not a native
 * button or input (or is out of the tab order) does not show at all.
 */
export function tabStops(root: HTMLElement): string[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], [tabindex]",
    ),
  )
    .filter(
      (control) =>
        !control.hasAttribute("disabled") &&
        control.getAttribute("tabindex") !== "-1" &&
        control.getAttribute("aria-hidden") !== "true",
    )
    .map(nameOf);
}

/** A control's name as these controls are named: its aria-label, its `<label for>`, or its own text. */
function nameOf(control: HTMLElement): string {
  const own = control.getAttribute("aria-label");
  if (own) return own;
  const label = control.id
    ? control.ownerDocument.querySelector(`label[for="${control.id}"]`)
    : null;
  return (label?.textContent ?? control.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Fixes "now" without faking the timers React and the test library run on. */
export function freezeNow(iso: string) {
  jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "queueMicrotask",
      "nextTick",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
      "performance",
      "hrtime",
    ],
  });
}

/** jsdom has no ResizeObserver; the Radix radio inside a form only needs it to exist. */
export function stubResizeObserver() {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
