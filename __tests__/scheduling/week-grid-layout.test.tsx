/**
 * The week grid end to end: the one hidden stretch and its controls, rows that
 * share the frame, busy runs as labelled blocks over named cells, the
 * host-only states and the learner's one look.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("../../hooks/scheduling/useCalendarData", () => ({
  useCalendarData: (options: Record<string, unknown>) => {
    calendarOptions = options;
    return calendarData;
  },
}));

vi.mock("../../hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: () => null,
  useEventSlotAllocation: (options: Record<string, unknown>) => {
    allocationOptions = options;
    return allocation;
  },
}));

import React from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

import {
  UnifiedCalendar,
  type UnifiedCalendarProps,
} from "@/components/scheduling/UnifiedCalendar";
import { SLOT_STATUS_TOKENS } from "@/lib/scheduling/interval-status-tokens";
import type { ServerCell } from "@/lib/scheduling/week-grid-model";
import { HIDDEN_CONTROL_PX } from "@/lib/scheduling/week-grid-rows";
import { cellInstant } from "@/lib/time/grid-zone";
import { cellMap, serverCell } from "../fixtures/grid-cells";

const ATOM = 30 * 60 * 1000;
const ZONE = "America/New_York";
/** Wed 12 Jun 2030: a June week far ahead, no clock change, nothing past. */
const FOCUS_AT = new Date(Date.UTC(2030, 5, 12, 14, 0));

/** The instant of `hour:minute` on `date` June 2030 in the grid zone. */
function at(date: number, hour: number, minute = 0): number {
  return cellInstant(new Date(2030, 5, date, 12), hour, minute, ZONE).getTime();
}

/** 09:00–12:00 and 13:00–17:00 on Tue 11 and Wed 12 Jun: lunch stays closed. */
function openDays(): Map<number, ServerCell> {
  const map = new Map<number, ServerCell>();
  for (const date of [11, 12]) {
    for (const [fromHour, toHour] of [
      [9, 12],
      [13, 17],
    ]) {
      const start = cellInstant(
        new Date(2030, 5, date, 12),
        fromHour,
        0,
        ZONE,
      ).getTime();
      for (let at = start; at < start + (toHour - fromHour) * 2 * ATOM;) {
        map.set(at, {
          startMs: at,
          endMs: at + ATOM,
          bookingStatus: "available",
          tooSoon: false,
          limitReached: false,
          overlappingAppointments: [],
        });
        at += ATOM;
      }
    }
  }
  return map;
}

const toastMock = vi.hoisted(() => vi.fn());
let calendarData: Record<string, unknown>;
/** What the grid last asked its data hook for. */
let calendarOptions: Record<string, unknown> = vi.hoisted(() => ({}));
let allocation: Record<string, unknown>;
/** What the grid last handed the allocation hook. */
let allocationOptions: Record<string, unknown> = vi.hoisted(() => ({}));

beforeEach(() => {
  toastMock.mockClear();
  window.sessionStorage.clear();
  calendarData = {
    expertDetails: { id: "expert-1", name: "Ada" },
    serverCells: openDays(),
    coHostClosedStarts: new Set(),
    cellsWindow: null,
    availableSlots: [],
    eventSlots: [],
    eventTentativeSlots: [],
    eventOccurrences: [],
    proposals: [],
    mentorshipMeta: null,
    quota: null,
    loading: false,
    refreshing: false,
    error: null,
    eventSlotsFailed: false,
    availabilityFreshness: { freshness: "unknown", label: null, failed: false },
    refetch: vi.fn(),
    refetchEventSlots: vi.fn(),
    refetchAvailability: vi.fn(),
  };
  allocation = {
    selectedSlots: [],
    isAllocating: false,
    isValid: true,
    validationErrors: [],
    requiredSlots: 2,
    toggleSlot: vi.fn(),
    clearSlots: vi.fn(),
    removeSlots: vi.fn(),
    setSelectedSlots: vi.fn(),
    manualAllocate: vi.fn(),
    autoAllocate: vi.fn(),
    partialOffer: null,
    dismissPartialOffer: vi.fn(),
    slotLimits: { slotsPerSession: 2, maxSlots: 10, totalSessions: 5 },
    canAddSlot: () => true,
  };
});

/** The allocate grid for a 1:1, with any props a case changes. */
function gridElement(overrides: Partial<UnifiedCalendarProps> = {}) {
  return (
    <UnifiedCalendar
      expertId="expert-1"
      eventType="consultation"
      eventId="consultation-1"
      mode="allocate"
      durationInHours={1}
      viewerZone={ZONE}
      focus={{ at: FOCUS_AT, precision: "session" }}
      {...overrides}
    />
  );
}

function renderGrid(overrides: Partial<UnifiedCalendarProps> = {}) {
  return render(gridElement(overrides));
}

function rowHeaders(): string[] {
  const grid = screen.getByRole("grid");
  return within(grid)
    .getAllByRole("rowheader")
    .map((header) => header.textContent ?? "");
}

/** The control standing in for a hidden run of rows. */
function hiddenControl(position: "top" | "middle" | "bottom"): HTMLElement {
  const control = screen
    .getByRole("grid")
    .querySelector<HTMLElement>(`[data-hidden-rows="${position}"]`);
  if (!control) throw new Error(`no ${position} control`);
  return control;
}

it("runs at full height inside a page that scrolls as one", () => {
  const frameOf = () => screen.getByRole("grid").parentElement;
  const { unmount } = renderGrid({ mode: "select" });
  expect(frameOf()).toHaveClass("overflow-y-auto");
  expect(screen.getByTestId("session-tray")).toHaveClass("xl:overflow-y-auto");
  unmount();
  renderGrid({ mode: "select", pageScroll: true });
  expect(frameOf()).not.toHaveClass("overflow-y-auto");
  expect(screen.getByTestId("session-tray")).not.toHaveClass(
    "xl:overflow-y-auto",
  );
});

describe("UnifiedCalendar hidden rows", () => {
  it("draws 08:00 to 18:00 by default, with lunch still visible as closed cells", () => {
    renderGrid();
    const headers = rowHeaders();
    // 09:00–17:00 open, an hour kept either side: 08:00 … 17:30, 20 rows.
    expect(headers).toHaveLength(20);
    expect(headers[0]).toMatch(/^8:00/);
    expect(headers[headers.length - 1]).toMatch(/^5:30/);
    const lunch = screen
      .getByRole("grid")
      .querySelector(`[data-slot-start="2030-06-12T16:00:00.000Z"]`);
    expect(lunch).toHaveAttribute("data-slot-state", "unavailable");
  });

  it("has no Open hours | Full day toggle", () => {
    renderGrid();
    for (const name of ["Open hours", "Full day"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("names the closed ends of the day on the grid's own edges", () => {
    renderGrid();
    expect(
      within(screen.getByRole("grid")).getByRole("button", {
        name: "Earlier, 12:00 am to 8:00 am. Nothing open this week. Show these hours.",
      }),
    ).toBe(hiddenControl("top"));
    expect(
      within(screen.getByRole("grid")).getByRole("button", {
        name: "Later, 6:00 pm to 12:00 am. Nothing open this week. Show these hours.",
      }),
    ).toBe(hiddenControl("bottom"));
  });

  it("reveals Earlier in place, moves focus into it and leaves Later alone", () => {
    renderGrid();
    fireEvent.click(hiddenControl("top"));

    const headers = rowHeaders();
    expect(headers).toHaveLength(36);
    expect(headers[0]).toMatch(/^12:00/);
    expect(
      screen.getByRole("grid").querySelector('[data-hidden-rows="top"]'),
    ).toBeNull();
    expect(hiddenControl("bottom")).toBeInTheDocument();
    // 7:30 am, the revealed row beside the rows already drawn.
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(
      /7:30 am$/,
    );
    expect(screen.getByText("Showing 12:00 am to 8:00 am.")).toHaveRole(
      "status",
    );

    fireEvent.click(hiddenControl("bottom"));
    expect(rowHeaders()).toHaveLength(48);
  });

  it("shows one labelled break when open time wraps the viewer's midnight", () => {
    // Open 19:30 to 04:30 on the viewer's clock, every night of the week.
    const cells: ServerCell[] = [];
    for (let date = 8; date <= 15; date += 1) {
      for (let start = at(date, 19, 30); start < at(date + 1, 4, 30);) {
        cells.push(serverCell(start));
        start += ATOM;
      }
    }
    calendarData.serverCells = cellMap(cells);
    renderGrid();

    // 12:00 am … 5:00 am and 6:30 pm … 11:30 pm: 11 + 11 rows around the break.
    expect(rowHeaders()).toHaveLength(22);
    const control = hiddenControl("middle");
    expect(control.textContent).toBe(
      "5:30 am to 6:30 pm, nothing open this week·Show",
    );
    expect(control).toHaveAccessibleName(
      "5:30 am to 6:30 pm, nothing open this week. Show these hours.",
    );
    expect(
      screen.getByRole("grid").querySelectorAll("[data-hidden-rows]"),
    ).toHaveLength(1);

    fireEvent.click(control);
    expect(rowHeaders()).toHaveLength(48);
  });

  it("shows the whole day, with no control, for a week with nothing open", () => {
    calendarData.serverCells = new Map();
    renderGrid();
    expect(rowHeaders()).toHaveLength(48);
    expect(
      screen.getByRole("grid").querySelectorAll("[data-hidden-rows]"),
    ).toHaveLength(0);
  });

  it("keeps a block on its own rows below a control", () => {
    const cells = openDays();
    cells.set(at(12, 10), {
      ...(cells.get(at(12, 10)) as ServerCell),
      bookingStatus: "fully-booked",
    });
    calendarData.serverCells = cells;
    renderGrid();
    const block = screen
      .getByTestId("grid-blocks")
      .querySelector<HTMLElement>("[data-block-state='fullyBooked']");
    // Track 1 is Earlier; 08:00 is track 2, so 10:00 is track 6.
    expect(block?.style.gridRow).toBe("6 / span 1");
    expect(screen.getByTestId("grid-blocks").style.gridTemplateRows).toMatch(
      new RegExp(`^${HIDDEN_CONTROL_PX}px var\\(--grid-row\\)`),
    );
  });
});

describe("UnifiedCalendar fitted rows", () => {
  const original = globalThis.ResizeObserver;
  let resize: ((height: number) => void) | null = null;

  beforeEach(() => {
    resize = null;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(): void {
        resize = (height) =>
          this.callback(
            [{ contentRect: { height } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      unobserve(): void {}
      disconnect(): void {}
    };
  });
  afterEach(() => {
    globalThis.ResizeObserver = original;
  });

  const rowHeight = () =>
    (
      screen.getByRole("grid").parentElement as HTMLElement
    ).style.getPropertyValue("--grid-row");

  it("draws 24 px rows until the frame is measured", () => {
    renderGrid();
    expect(rowHeight()).toBe("24px");
  });

  it("shares a tall frame between the rows, up to 40 px", () => {
    renderGrid();
    // 20 rows, two controls and the 64 px header in a 784 px frame.
    act(() => resize?.(64 + 2 * HIDDEN_CONTROL_PX + 20 * 33));
    expect(rowHeight()).toBe("33px");
    act(() => resize?.(4000));
    expect(rowHeight()).toBe("40px");
  });

  it("keeps 24 px rows and scrolls when the rows outgrow the frame", () => {
    renderGrid();
    act(() => resize?.(300));
    expect(rowHeight()).toBe("24px");
  });
});

describe("UnifiedCalendar session blocks", () => {
  it("draws a 90-minute booking as one labelled block over three named cells", () => {
    const cells = openDays();
    for (let start = at(12, 10); start < at(12, 11, 30); start += ATOM) {
      cells.set(start, {
        startMs: start,
        endMs: start + ATOM,
        bookingStatus: "fully-booked",
        tooSoon: false,
        limitReached: false,
        overlappingAppointments: [
          { id: "appt-1", type: "Consultation", title: "Spanish B1" },
        ],
      });
    }
    calendarData.serverCells = cells;
    renderGrid();

    const layer = screen.getByTestId("grid-blocks");
    expect(layer).toHaveAttribute("aria-hidden");
    const booked = layer.querySelectorAll("[data-block-state='fullyBooked']");
    expect(booked).toHaveLength(1);
    expect(booked[0].textContent).toMatch(/^Spanish B1 · 10:00 am – 11:30 am$/);

    const grid = screen.getByRole("grid");
    const underneath = grid.querySelectorAll("[data-slot-state='fullyBooked']");
    expect(underneath).toHaveLength(3);
    for (const button of Array.from(underneath)) {
      expect(button.getAttribute("aria-label")).toMatch(/^Booked · Wed/);
      // The cells carry no run-label text any more; the block does.
      expect(button.textContent).toBe("");
    }
  });
});

function cellButton(startMs: number): HTMLElement {
  const button = screen
    .getByRole("grid")
    .querySelector<HTMLElement>(
      `[data-slot-start="${new Date(startMs).toISOString()}"]`,
    );
  if (!button) throw new Error("cell not drawn");
  return button;
}

describe("UnifiedCalendar hover ghost", () => {
  it("previews exactly the session a click then asks the selection for", () => {
    renderGrid();
    const tenAm = cellButton(at(12, 10));
    fireEvent.mouseEnter(tenAm);

    const ghost = screen
      .getByTestId("grid-blocks")
      .querySelectorAll("[data-ghost='fits']");
    expect(ghost).toHaveLength(1);
    expect(ghost[0].textContent).toMatch(/^New session · 10:00 am – 11:00 am$/);

    fireEvent.click(tenAm);
    const toggleSlot = allocation.toggleSlot as Mock;
    expect(toggleSlot).toHaveBeenCalledTimes(1);
    const [, group] = toggleSlot.mock.calls[0] as [
      unknown,
      { startTime: Date; endTime: Date }[],
    ];
    expect(group[0].startTime.toISOString()).toBe(
      ghost[0].getAttribute("data-ghost-start"),
    );
    expect(group[group.length - 1].endTime.toISOString()).toBe(
      ghost[0].getAttribute("data-ghost-end"),
    );
  });

  it("follows keyboard focus and says when a session cannot fit", () => {
    // 11:30 is the last free half-hour before lunch and 11:00 is taken,
    // so no 1-hour session fits around it.
    const cells = openDays();
    cells.set(at(12, 11), {
      ...(cells.get(at(12, 11)) as ServerCell),
      bookingStatus: "fully-booked",
    });
    calendarData.serverCells = cells;
    renderGrid();
    fireEvent.focus(cellButton(at(12, 11, 30)));
    const ghost = screen
      .getByTestId("grid-blocks")
      .querySelector("[data-ghost]");
    expect(ghost).toHaveAttribute("data-ghost", "blocked");
    expect(ghost?.textContent).toBe(
      "No room for a 1 hour session: 12:00 pm is marked “Closed”",
    );
  });

  it("a cell that picks an earlier start says the whole range before the click, and again after it", () => {
    // 11:30 is the last free half-hour before lunch, so a click takes 11:00.
    const { rerender } = renderGrid();
    const cell = cellButton(at(12, 11, 30));
    expect(cell).toHaveAccessibleName(
      /^Open · Wed.*11:30.*\. Picks 11:00 am – 12:00 pm$/,
    );
    expect(cell.title).toContain("Picks 11:00 am – 12:00 pm");
    expect(cell.title).not.toContain("Open to book");
    fireEvent.click(cell);
    const group = (allocation.toggleSlot as Mock).mock.calls[0][1] as {
      startTime: Date;
    }[];
    expect(group[0].startTime.getTime()).toBe(at(12, 11));
    allocation.selectedSlots = group;
    rerender(gridElement());
    expect(
      within(screen.getByTestId("session-tray")).getByRole("status"),
    ).toHaveTextContent(/^Picked Wed.*11:00 am – 12:00 pm\. /);
  });

  it("stops reading out a pick once it is taken back another way", () => {
    const pick = (...starts: number[]) => {
      allocation.selectedSlots = starts.map((startMs) => ({
        startTime: new Date(startMs),
        endTime: new Date(startMs + ATOM),
      }));
    };
    const line = () =>
      within(screen.getByTestId("session-tray")).getByRole("status");
    const { rerender } = renderGrid();
    fireEvent.click(cellButton(at(12, 11)));
    pick(at(12, 11), at(12, 11, 30));
    rerender(gridElement());
    expect(line()).toHaveTextContent(/^Picked Wed/);
    pick();
    rerender(gridElement());
    expect(line()).not.toHaveTextContent("Picked Wed");
  });

  it.each([
    ["a booking", { bookingStatus: "fully-booked" }, "Booked"],
    [
      "a co-host's closed time",
      { outsideCoHostHours: true },
      "Outside a co-host's hours",
    ],
  ])(
    "a start cut short by %s says so on the cell and on the click",
    (_what, busy, state) => {
      const cells = openDays();
      const mark = (startMs: number, extra: object) =>
        cells.set(startMs, {
          ...(cells.get(startMs) as ServerCell),
          ...extra,
        });
      mark(at(12, 9, 30), { bookingStatus: "fully-booked" });
      mark(at(12, 10, 30), busy);
      calendarData.serverCells = cells;
      renderGrid();
      const cell = cellButton(at(12, 10));
      const reason = `No room for a 1 hour session: 10:30 am is marked “${state}”`;
      expect(cell.getAttribute("aria-label")).toMatch(
        new RegExp(`\\. ${reason}$`),
      );
      fireEvent.click(cell);
      expect(allocation.toggleSlot).not.toHaveBeenCalled();
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Not enough time here",
          description: `${reason}. Pick another time.`,
        }),
      );
    },
  );

  it("a cell whose pick the plan would refuse promises nothing", () => {
    allocation.canAddSlot = () => false;
    renderGrid();
    expect(cellButton(at(12, 10)).getAttribute("aria-label")).not.toContain(
      "Picks",
    );
  });

  it("clears when the pointer leaves the grid", () => {
    renderGrid();
    fireEvent.mouseEnter(cellButton(at(12, 10)));
    fireEvent.mouseLeave(screen.getByRole("grid").parentElement as Element);
    expect(
      screen.getByTestId("grid-blocks").querySelector("[data-ghost]"),
    ).toBeNull();
  });
});

describe("UnifiedCalendar whole-session deselect", () => {
  it("removes only the picked session holding the clicked half-hour", () => {
    const atom = (startMs: number) => ({
      startTime: new Date(startMs),
      endTime: new Date(startMs + ATOM),
      isAvailable: true,
      isBooked: false,
    });
    // Two back-to-back 1-hour picks: 10:00–11:00 and 11:00–12:00.
    allocation.selectedSlots = [0, 1, 2, 3].map((i) =>
      atom(at(12, 10) + i * ATOM),
    );
    renderGrid();
    fireEvent.click(cellButton(at(12, 11, 30)));

    expect(allocation.toggleSlot).not.toHaveBeenCalled();
    const removeSlots = allocation.removeSlots as Mock;
    expect(removeSlots).toHaveBeenCalledTimes(1);
    const removed = (removeSlots.mock.calls[0][0] as { startTime: Date }[]).map(
      (slot) => slot.startTime.getTime(),
    );
    expect(removed).toEqual([at(12, 11), at(12, 11, 30)]);
  });
});

describe("UnifiedCalendar N fit", () => {
  it("prints whole sessions that fit in each week header", () => {
    renderGrid();
    const fits = Array.from(
      screen.getByRole("grid").querySelectorAll("[data-day-fit]"),
    ).map((element) => element.textContent);
    // Sun 9 … Sat 15 Jun; Tue and Wed hold 3 + 4 one-hour sessions.
    expect(fits).toEqual([
      "None fit",
      "None fit",
      "7 fit",
      "7 fit",
      "None fit",
      "None fit",
      "None fit",
    ]);
  });

  it("counts the month by the grid zone's days and starts weeks on the cycle's weekday", () => {
    const cells = openDays();
    // 21:00–23:00 on Thu 13 in New York is already Fri 14 in UTC.
    for (let start = at(13, 21); start < at(13, 23); start += ATOM) {
      cells.set(start, {
        startMs: start,
        endMs: start + ATOM,
        bookingStatus: "available",
        tooSoon: false,
        limitReached: false,
        overlappingAppointments: [],
      });
    }
    calendarData.serverCells = cells;
    render(
      <UnifiedCalendar
        expertId="expert-1"
        eventType="mentorship"
        eventId="subscription-1"
        mode="allocate"
        sessionDurationInHours={1}
        sessionsPerWeek={2}
        // A Monday cycle start in the grid zone: weeks run Monday to Sunday.
        allowedStart={new Date(at(10, 0))}
        allowedEnd={new Date(at(30, 0))}
        viewerZone={ZONE}
        focus={{ at: FOCUS_AT, precision: "session" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Month" }));

    const fitOn = (key: string) =>
      document.querySelector(`[data-month-day="${key}"]`)?.textContent;
    expect(fitOn("2030-06-12")).toBe("127 fit");
    expect(fitOn("2030-06-13")).toBe("132 fit");
    expect(fitOn("2030-06-14")).toBe("14None fit");

    const firstCell = document.querySelector("[data-month-day]");
    const grid = firstCell?.parentElement as HTMLElement;
    const headers = Array.from(grid.children)
      .slice(0, 7)
      .map((element) => element.textContent);
    expect(headers[0]).toBe("Mon");
    // 1 Jun 2030 is a Saturday: five blanks (Mon–Fri) lead the month.
    expect(Array.from(grid.children).indexOf(firstCell as Element)).toBe(7 + 5);
  });
});

describe("UnifiedCalendar on the night the clocks go back", () => {
  // New York reads 1:30 am twice on Sun 3 Nov 2030, at 05:30Z and at 06:30Z.
  const FIRST = Date.UTC(2030, 10, 3, 5, 30);
  const SECOND = FIRST + 2 * ATOM;

  it("tells the booked 1:30 from the free one, by keyboard too, and names both offsets over the week", () => {
    const cells = new Map<number, ServerCell>();
    for (let start = FIRST - ATOM; start < SECOND + 2 * ATOM; start += ATOM) {
      const held = start === FIRST || start === FIRST + ATOM;
      cells.set(start, {
        startMs: start,
        endMs: start + ATOM,
        bookingStatus: held ? "fully-booked" : "available",
        tooSoon: false,
        limitReached: false,
        overlappingAppointments: held
          ? [{ id: "appt-1", type: "Class", title: "Design cohort" }]
          : [],
      });
    }
    calendarData.serverCells = cells;
    allocation.selectedSlots = [0, 1].map((i) => ({
      startTime: new Date(SECOND + i * ATOM),
      endTime: new Date(SECOND + (i + 1) * ATOM),
      isAvailable: true,
      isBooked: false,
    }));
    renderGrid({ focus: { at: new Date(SECOND), precision: "session" } });

    expect(cellButton(FIRST).getAttribute("aria-label")).toMatch(
      /Sun,? 3 Nov, 1:30 am EDT$/,
    );
    const free = cellButton(SECOND);
    expect(free.getAttribute("aria-label")).toMatch(
      /Sun,? 3 Nov, 1:30 am EST$/,
    );
    // The arrow keys read the same names: one row up from the second 1:30 is the second 1:00.
    free.focus();
    fireEvent.keyDown(free, { key: "ArrowUp" });
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(
      /1:00 am EST$/,
    );
    const tray = screen.getByTestId("session-tray");
    expect(
      within(tray).getByRole("button", {
        name: /^Remove session 1.*1:30 am EST – 2:30 am EST/,
      }),
    ).toBeTruthy();
    expect(screen.getByTestId("zone-switch").textContent).toContain(
      "Times shown in EDT (UTC-04:00) and EST (UTC-05:00)",
    );
  });
});

describe("UnifiedCalendar session tray", () => {
  it("numbers each picked session with a remove button and leaves a slot for the next", () => {
    const atom = (startMs: number) => ({
      startTime: new Date(startMs),
      endTime: new Date(startMs + ATOM),
      isAvailable: true,
      isBooked: false,
    });
    allocation.selectedSlots = [0, 1, 2, 3].map((i) =>
      atom(at(12, 13) + i * ATOM),
    );
    allocation.requiredSlots = 6;
    renderGrid();

    const tray = screen.getByTestId("session-tray");
    const picks = within(
      within(tray).getByRole("list", { name: "Picked times" }),
    ).getAllByRole("listitem");
    expect(picks.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^Session 1 · Wed,? 12 Jun · 1:00 pm – 2:00 pm/),
      expect.stringMatching(/^Session 2 · Wed,? 12 Jun · 2:00 pm – 3:00 pm/),
      expect.stringMatching(/^Session 3 · choose a free time on the grid$/),
    ]);

    fireEvent.click(
      within(tray).getByRole("button", { name: /^Remove session 2/ }),
    );
    const removed = (
      (allocation.removeSlots as Mock).mock.calls[0][0] as {
        startTime: Date;
      }[]
    ).map((slot) => slot.startTime.getTime());
    expect(removed).toEqual([at(12, 14), at(12, 14, 30)]);
  });

  it("holds the save actions, and leaves the legend to the Key button", () => {
    render(
      <UnifiedCalendar
        expertId="expert-1"
        eventType="consultation"
        eventId="consultation-1"
        mode="allocate"
        durationInHours={1}
        viewerZone={ZONE}
        showAllocationButtons
        onClose={() => {}}
        legend={<p>Legend here</p>}
        warnings={["Only 7 of 9 weeks have room."]}
      />,
    );
    const tray = screen.getByTestId("session-tray");
    for (const name of ["Cancel", "Auto-schedule", "Save picked times"]) {
      expect(within(tray).getByRole("button", { name })).toBeInTheDocument();
    }
    expect(tray.textContent).not.toContain("Legend here");
    expect(tray.textContent).toContain("Only 7 of 9 weeks have room.");
    expect(document.body.textContent).not.toContain("Legend here");
    fireEvent.click(screen.getByRole("button", { name: "Key" }));
    const key = screen.getByRole("dialog", { name: "What the colours mean" });
    expect(key.textContent).toContain("Legend here");
    // No dates on this booking, so no boundary line to explain.
    expect(key.textContent).not.toContain("Heavy line");
  });
});

describe("UnifiedCalendar context row", () => {
  it("puts the plan, window, earliest start and zone on one row of chips", () => {
    calendarData.leadMs = 2 * 60 * 60 * 1000;
    render(
      <UnifiedCalendar
        expertId="expert-1"
        eventType="class"
        eventId="class-1"
        mode="allocate"
        sessionDurationInHours={1}
        sessionsPerWeek={2}
        totalSessions={8}
        allowedStart={new Date(at(10, 0))}
        allowedEnd={new Date(at(30, 0))}
        viewerZone={ZONE}
        showZoneSwitch={false}
        zoneSwitch={{
          zone: "Asia/Kolkata",
          usingDeviceZone: false,
          canSwitch: false,
          toggle: () => {},
        }}
        contextChips={[{ key: "class-plan", label: "Class", value: "Monthly" }]}
        focus={{ at: FOCUS_AT, precision: "session" }}
      />,
    );
    const row = screen.getByTestId("scheduling-context");
    const text = row.textContent ?? "";
    expect(text).toMatch(/^Class Monthly/);
    expect(text).toContain("Plan 2 a week · 1 hour each");
    expect(text).toMatch(/Scheduling period 10 Jun 2030/);
    // The booking's dates are the one emphasised chip.
    expect(
      Array.from(row.querySelectorAll("[data-emphasis]")).map((chip) =>
        chip.getAttribute("data-chip"),
      ),
    ).toEqual(["window"]);
    expect(text).toContain("Earliest start");
    expect(text).toContain("Times shown in IST (UTC+05:30)");
    // The class daily cap reads from the one cap table, not the weekly count.
    expect(screen.getByTestId("session-tray").textContent).toContain(
      "At most 2 sessions",
    );
  });
});

describe("UnifiedCalendar booking dates", () => {
  /** The boundary sides drawn on the cell starting at `startMs`. */
  const edgeAt = (startMs: number) =>
    cellButton(startMs)
      .closest("[role='gridcell']")
      ?.getAttribute("data-period-edge") ?? null;

  it("names a mentorship's plan week on the emphasised chip", () => {
    calendarData.quota = {
      unit: "week",
      capacity: 2,
      weekNumber: 3,
      weekCount: 12,
      filled: 0,
      remainingThisCycle: 2,
      allBooked: false,
      windowStart: new Date(at(10, 0)).toISOString(),
      windowEnd: new Date(at(17, 0)).toISOString(),
      planEndsAt: new Date(at(30, 0)).toISOString(),
      perDayCap: 1,
      fullDays: [],
      schedulingTimezone: ZONE,
    };
    renderGrid({
      eventType: "mentorship",
      eventId: "subscription-1",
      sessionDurationInHours: 1,
      sessionsPerWeek: 2,
      allowedStart: new Date(at(10, 0)),
      allowedEnd: new Date(at(17, 0)),
    });
    const chips = screen
      .getByTestId("scheduling-context")
      .querySelectorAll("[data-emphasis]");
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toMatch(/^Plan week 3 of 12 10 Jun 2030/);
    expect(screen.getByTestId("scheduling-context").textContent).not.toMatch(
      /\bWeek 3 of 12\b.*\bWeek 3 of 12\b/,
    );
  });

  it("draws the boundary where the dates start part-way through a day, stepping across the column", () => {
    // The dates start Tue 11 Jun at 1:00 pm and run past the shown week.
    renderGrid({
      allowedStart: new Date(at(11, 13)),
      allowedEnd: new Date(at(30, 0)),
    });
    // Tuesday's first in-dates row: the line above it and to its left.
    expect(edgeAt(at(11, 13))).toBe("tl");
    expect(edgeAt(at(11, 13, 30))).toBe("l");
    // Tuesday morning is outside; Wednesday morning starts at the column line.
    expect(edgeAt(at(11, 9))).toBeNull();
    expect(edgeAt(at(12, 9))).toBe("l");
    expect(edgeAt(at(12, 13))).toBeNull();
  });

  it("draws the boundary where the dates end inside the shown week", () => {
    // The dates end Wed 12 Jun at 11:00 am.
    renderGrid({
      allowedStart: new Date(at(1, 0)),
      allowedEnd: new Date(at(12, 11)),
    });
    // Wednesday's last in-dates row: the line under it and to its right.
    expect(edgeAt(at(12, 10, 30))).toBe("rb");
    expect(edgeAt(at(12, 10))).toBe("r");
    // Tuesday afternoon is the last in-dates time on its rows; its morning is not.
    expect(edgeAt(at(11, 13))).toBe("r");
    expect(edgeAt(at(11, 9))).toBeNull();
  });

  it("explains the heavy line in the key", () => {
    renderGrid({
      legend: <p>Legend here</p>,
      allowedStart: new Date(at(11, 13)),
      allowedEnd: new Date(at(30, 0)),
    });
    fireEvent.click(screen.getByRole("button", { name: "Key" }));
    expect(screen.getByRole("dialog").textContent).toContain(
      "Heavy line: where this booking's dates start and end",
    );
  });
});

describe("UnifiedCalendar ways forward", () => {
  const tray = () => screen.getByTestId("session-tray");
  /** A mentorship whose plan week is Mon 10 to Sun 16 Jun, all of it loaded. */
  const PLAN_WEEK: Partial<UnifiedCalendarProps> = {
    eventType: "mentorship",
    eventId: "subscription-1",
    sessionDurationInHours: 1,
    sessionsPerWeek: 3,
    allowedStart: new Date(at(10, 0)),
    allowedEnd: new Date(at(17, 0)),
    showAllocationButtons: true,
  };
  /** `count` one-hour picks from 9:00 on Tue 11 Jun, then Wed 12 Jun. */
  function pick(count: number): void {
    allocation.selectedSlots = [11, 12].slice(0, count).flatMap((date) =>
      [at(date, 9), at(date, 9, 30)].map((start) => ({
        startTime: new Date(start),
        endTime: new Date(start + ATOM),
        isAvailable: true,
        isBooked: false,
      })),
    );
  }

  beforeEach(() => {
    calendarData.cellsWindow = { startMs: at(10, 0), endMs: at(17, 0) };
    calendarData.eventSlotsLoaded = true;
    allocation.requiredSlots = 6;
  });

  describe("the shortage", () => {
    it("says before any pick that fewer sessions fit in the open hours than the week needs", () => {
      // Two open days and one session a day: two of the three fit.
      renderGrid(PLAN_WEEK);
      expect(screen.getByTestId("tray-shortage").textContent).toBe(
        "2 of 3 fit in your open hours",
      );
    });

    it("keeps auto-schedule on while something fits, and off when nothing does", () => {
      const auto = () =>
        screen.getByRole("button", { name: "Auto-schedule this week" });
      const { unmount } = renderGrid(PLAN_WEEK);
      expect(auto()).toBeEnabled();
      unmount();

      calendarData.serverCells = new Map();
      renderGrid(PLAN_WEEK);
      expect(screen.getByTestId("tray-shortage").textContent).toBe(
        "0 of 3 fit in your open hours",
      );
      expect(auto()).toBeDisabled();
    });

    it("stays the same as the expert picks", () => {
      pick(2);
      renderGrid(PLAN_WEEK);
      expect(screen.getByTestId("tray-shortage").textContent).toBe(
        "2 of 3 fit in your open hours",
      );
    });

    it("waits for this booking's own sessions, which the count reads", () => {
      calendarData.eventSlotsLoaded = false;
      renderGrid(PLAN_WEEK);
      expect(screen.queryByTestId("tray-shortage")).toBeNull();
    });

    it("says nothing when the open hours hold what is needed", () => {
      allocation.requiredSlots = 4;
      renderGrid(PLAN_WEEK);
      expect(screen.queryByTestId("tray-shortage")).toBeNull();
    });

    it("says nothing unless the loaded times cover the booking's whole dates", () => {
      // A class's period runs past the one week the grid has loaded.
      renderGrid({
        ...PLAN_WEEK,
        eventType: "class",
        eventId: "class-1",
        allowedEnd: new Date(at(30, 0)),
      });
      expect(screen.queryByTestId("tray-shortage")).toBeNull();
    });
  });

  describe("Save N now", () => {
    it("saves part of a mentorship's week and says what happens to the rest", () => {
      pick(2);
      renderGrid(PLAN_WEEK);
      const save = within(tray()).getByRole("button", { name: "Save 2 now" });
      expect(save).toBeEnabled();
      expect(tray().textContent).toContain(
        "The other 1 session stays to be placed later. Your learner is told now how many are booked.",
      );
      fireEvent.click(save);
      expect(allocation.manualAllocate).toHaveBeenCalledWith({
        allowPartial: true,
      });
    });

    it("saves a full week as before, with no partial flag", () => {
      pick(2);
      allocation.requiredSlots = 4;
      renderGrid(PLAN_WEEK);
      fireEvent.click(
        within(tray()).getByRole("button", { name: "Save picked times" }),
      );
      expect(allocation.manualAllocate).toHaveBeenCalledWith(undefined);
    });

    it("saves part of a class that still needs times, and says it can't be sold yet", () => {
      pick(2);
      renderGrid({
        ...PLAN_WEEK,
        eventType: "class",
        eventId: "class-1",
        totalSessions: 3,
      });
      expect(tray().textContent).toContain(
        "The other 1 session can be added later. The class can't be sold until every session has a time.",
      );
      fireEvent.click(
        within(tray()).getByRole("button", { name: "Save 2 now" }),
      );
      expect(allocation.manualAllocate).toHaveBeenCalledWith({
        allowPartial: true,
      });
    });

    it("is not offered for a class planned again, which is saved whole", () => {
      pick(2);
      calendarData.eventOccurrences = [11, 12, 13].map((date) => ({
        id: `occ-${date}`,
        startsAt: new Date(at(date, 15)).toISOString(),
        endsAt: new Date(at(date, 16)).toISOString(),
        completionStatus: "SCHEDULED",
        isTentative: false,
        deletedAt: null,
      }));
      renderGrid({
        ...PLAN_WEEK,
        eventType: "class",
        eventId: "class-1",
        totalSessions: 3,
      });
      expect(
        within(tray()).queryByRole("button", { name: /^Save \d+ now$/ }),
      ).toBeNull();
    });

    it("is not offered for a 1:1", () => {
      pick(2);
      renderGrid({
        ...PLAN_WEEK,
        eventType: "consultation",
        durationInHours: 1,
      });
      expect(
        within(tray()).queryByRole("button", { name: /^Save \d+ now$/ }),
      ).toBeNull();
      expect(
        within(tray()).getByRole("button", { name: "Save picked times" }),
      ).toBeDisabled();
    });

    it("is not offered while released sessions are being re-placed", () => {
      pick(2);
      calendarData.eventTentativeSlots = [
        {
          startTime: new Date(at(13, 9)),
          endTime: new Date(at(13, 9, 30)),
          isAvailable: false,
          isBooked: true,
        },
      ];
      renderGrid(PLAN_WEEK);
      expect(
        within(tray()).queryByRole("button", { name: /^Save \d+ now$/ }),
      ).toBeNull();
      expect(
        within(tray()).getByRole("button", { name: "Save picked times" }),
      ).toBeDisabled();
    });
  });

  describe("Place outside my hours", () => {
    const outside = () =>
      within(tray()).queryByRole("checkbox", {
        name: "Place outside my hours",
      });
    // 12:00 on Wed 12 Jun: the closed lunch hour, inside the drawn rows.
    const LUNCH = at(12, 12);

    it("is off until asked, and a click on closed time says how to ask", () => {
      renderGrid({ ...PLAN_WEEK, outsideHoursAllowed: true });
      expect(outside()).not.toBeChecked();
      expect(allocationOptions.allowOverride).toBeUndefined();
      expect(cellButton(LUNCH)).toHaveAttribute("aria-disabled", "true");

      fireEvent.click(cellButton(LUNCH));
      expect(allocation.toggleSlot).not.toHaveBeenCalled();
      expect(toastMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Outside your hours" }),
      );
    });

    it("lets closed time be picked once switched on", () => {
      renderGrid({ ...PLAN_WEEK, outsideHoursAllowed: true });
      fireEvent.click(outside() as HTMLElement);

      expect(outside()).toBeChecked();
      const lunch = cellButton(LUNCH);
      expect(lunch).not.toHaveAttribute("aria-disabled");
      expect(lunch).toHaveAttribute("data-slot-state", "unavailable");
      expect(lunch.getAttribute("title")).toContain(
        "Picks 12:00 pm – 1:00 pm. For this booking only.",
      );

      fireEvent.click(lunch);
      const [, group] = (allocation.toggleSlot as Mock).mock.calls[0] as [
        unknown,
        { startTime: Date }[],
      ];
      expect(group.map((slot) => slot.startTime.getTime())).toEqual([
        LUNCH,
        LUNCH + ATOM,
      ]);
    });

    it("on a class, leaves alone the closed time a co-host has not opened either", () => {
      calendarData.coHostClosedStarts = new Set([LUNCH, LUNCH + ATOM]);
      renderGrid({
        ...PLAN_WEEK,
        eventType: "class",
        eventId: "class-1",
        outsideHoursAllowed: true,
      });
      expect(calendarOptions.showCoHostClosed).toBe(true);
      fireEvent.click(outside() as HTMLElement);

      const lunch = cellButton(LUNCH);
      expect(lunch).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(lunch);
      expect(allocation.toggleSlot).not.toHaveBeenCalled();
      expect(toastMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Outside a co-host's hours" }),
      );
    });

    describe("the override", () => {
      const subject = { ...PLAN_WEEK, outsideHoursAllowed: true };
      const lunchPick = () =>
        [LUNCH, LUNCH + ATOM].map((start) => ({
          startTime: new Date(start),
          endTime: new Date(start + ATOM),
          isAvailable: false,
          isBooked: false,
        }));

      it("is not sent while every pick is inside the published hours, even switched on", () => {
        const view = renderGrid(subject);
        fireEvent.click(outside() as HTMLElement);
        expect(allocationOptions.allowOverride).toBeUndefined();

        pick(2);
        view.rerender(gridElement(subject));
        expect(outside()).toBeChecked();
        expect(allocationOptions.allowOverride).toBeUndefined();
      });

      it("is sent once a pick sits on closed time, and no longer once that pick is removed", () => {
        const view = renderGrid(subject);
        fireEvent.click(outside() as HTMLElement);
        pick(1);
        view.rerender(gridElement(subject));

        // The click picks the closed lunch hour; the hook then holds it.
        fireEvent.click(cellButton(LUNCH));
        const inHours = allocation.selectedSlots as unknown[];
        allocation.selectedSlots = [...inHours, ...lunchPick()];
        view.rerender(gridElement(subject));
        expect(allocationOptions.allowOverride).toBe(true);

        allocation.selectedSlots = inHours;
        view.rerender(gridElement(subject));
        expect(allocationOptions.allowOverride).toBeUndefined();
      });

      it("stays needed for a closed pick after the grid pages to another week", () => {
        const view = renderGrid(subject);
        fireEvent.click(outside() as HTMLElement);
        fireEvent.click(cellButton(LUNCH));
        allocation.selectedSlots = lunchPick();
        view.rerender(gridElement(subject));

        // Another week is loaded: the pick's own cells are no longer in hand.
        calendarData = {
          ...calendarData,
          serverCells: new Map(),
          cellsWindow: { startMs: at(17, 0), endMs: at(24, 0) },
        };
        view.rerender(gridElement(subject));
        expect(allocationOptions.allowOverride).toBe(true);
      });

      it("is dropped once the pick's hour is published, and stays dropped after paging away", () => {
        const view = renderGrid(subject);
        fireEvent.click(outside() as HTMLElement);
        fireEvent.click(cellButton(LUNCH));
        allocation.selectedSlots = lunchPick();
        view.rerender(gridElement(subject));
        expect(allocationOptions.allowOverride).toBe(true);

        // The expert publishes the lunch hour and the grid refreshes.
        const published = openDays();
        for (const start of [LUNCH, LUNCH + ATOM]) {
          published.set(start, serverCell(start));
        }
        calendarData = { ...calendarData, serverCells: published };
        view.rerender(gridElement(subject));
        expect(allocationOptions.allowOverride).toBeUndefined();

        calendarData = {
          ...calendarData,
          serverCells: new Map(),
          cellsWindow: { startMs: at(17, 0), endMs: at(24, 0) },
        };
        view.rerender(gridElement(subject));
        expect(allocationOptions.allowOverride).toBeUndefined();

        // The pick is in published hours now, so the switch does not take it.
        fireEvent.click(outside() as HTMLElement);
        expect(allocation.removeSlots).not.toHaveBeenCalled();
      });

      it("goes with the switch: switching off removes the closed pick and sends nothing", () => {
        const view = renderGrid(subject);
        fireEvent.click(outside() as HTMLElement);
        fireEvent.click(cellButton(LUNCH));
        allocation.selectedSlots = lunchPick();
        view.rerender(gridElement(subject));
        expect(allocationOptions.allowOverride).toBe(true);

        fireEvent.click(outside() as HTMLElement);
        expect(allocationOptions.allowOverride).toBeUndefined();
        const removed = (
          (allocation.removeSlots as Mock).mock.calls[0][0] as {
            startTime: Date;
          }[]
        ).map((slot) => slot.startTime.getTime());
        expect(removed).toEqual([LUNCH, LUNCH + ATOM]);
      });
    });

    it("never offers time outside the booking's dates, even switched on", () => {
      // The dates end at noon on Wed 12 Jun, so the lunch hour is outside them.
      renderGrid({
        ...PLAN_WEEK,
        allowedEnd: new Date(at(12, 12)),
        outsideHoursAllowed: true,
      });
      fireEvent.click(outside() as HTMLElement);
      expect(cellButton(LUNCH)).toHaveAttribute("aria-disabled", "true");
    });

    it("is neither shown nor sent where the surface does not offer it", () => {
      renderGrid({ ...PLAN_WEEK, eventType: "class", eventId: "class-1" });
      expect(outside()).toBeNull();
      expect(allocationOptions.allowOverride).toBeUndefined();

      fireEvent.click(cellButton(LUNCH));
      expect(allocation.toggleSlot).not.toHaveBeenCalled();
      expect(toastMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Slot unavailable" }),
      );
    });
  });

  describe("Edit my hours", () => {
    it("opens the expert's Availability page in a new tab", () => {
      renderGrid(PLAN_WEEK);
      const link = within(tray()).getByRole("link", { name: /^Edit my hours/ });
      expect(link).toHaveAttribute(
        "href",
        "/dashboard/expert/expert-1/availability",
      );
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      expect(link).toHaveAccessibleName("Edit my hours (opens in a new tab)");
    });

    it("is not shown where the grid does not own the save", () => {
      renderGrid({ ...PLAN_WEEK, mode: "select" });
      expect(within(tray()).queryByRole("link")).toBeNull();
    });
  });
});

describe("UnifiedCalendar needs attention", () => {
  // Wed 12 Jun, 6:00 to 7:00 am: before the 9:00 to 17:00 published hours.
  const SESSION = [at(12, 6), at(12, 6, 30)];
  const uncovered = () => {
    const cells = openDays();
    for (const start of SESSION) {
      cells.set(
        start,
        serverCell(start, {
          bookingStatus: "fully-booked",
          outsidePublishedHours: true,
        }),
      );
    }
    return cells;
  };
  /** The uncovered hour is a session of the booking being placed. */
  function ownSessionOutsideHours(): void {
    calendarData.serverCells = uncovered();
    calendarData.eventSlots = SESSION.map((start) => ({
      startTime: new Date(start),
      endTime: new Date(start + ATOM),
      isAvailable: false,
      isBooked: true,
    }));
  }
  const section = () =>
    within(screen.getByTestId("session-tray")).queryByRole("group", {
      name: "Needs attention this week",
    });
  const items = () => within(section() as HTMLElement).getAllByRole("button");

  it("lists this booking's session outside the published hours, as this week's", () => {
    ownSessionOutsideHours();
    renderGrid();
    expect(section()?.textContent).toContain("Outside your published hours");
    expect(items().map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^Wed,? 12 Jun · 6:00 am – 7:00 am$/),
    ]);
  });

  it("lists only the uncovered one of two back-to-back sessions, and jumps to it", () => {
    // 6:00 to 7:00 is covered by a published window; 7:00 to 8:00 is not.
    const first = [at(12, 6), at(12, 6, 30)];
    const second = [at(12, 7), at(12, 7, 30)];
    const cells = openDays();
    for (const start of first) {
      cells.set(start, serverCell(start, { bookingStatus: "fully-booked" }));
    }
    for (const start of second) {
      cells.set(
        start,
        serverCell(start, {
          bookingStatus: "fully-booked",
          outsidePublishedHours: true,
        }),
      );
    }
    calendarData.serverCells = cells;
    calendarData.eventSlots = [...first, ...second].map((start) => ({
      startTime: new Date(start),
      endTime: new Date(start + ATOM),
      isAvailable: false,
      isBooked: true,
    }));
    calendarData.eventOccurrences = [first, second].map(([start], index) => ({
      id: `occurrence-${index}`,
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(start + 2 * ATOM).toISOString(),
      completionStatus: "SCHEDULED",
      isTentative: false,
      deletedAt: null,
    }));
    renderGrid();

    expect(items().map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^Wed,? 12 Jun · 7:00 am – 8:00 am$/),
    ]);
    fireEvent.click(items()[0]);
    expect(document.activeElement).toBe(cellButton(second[0]));
  });

  it("keeps the session's rows drawn while the rest of the night stays hidden", () => {
    ownSessionOutsideHours();
    renderGrid();
    // Earlier now stops an hour before the session; the session itself is drawn.
    expect(hiddenControl("top")).toHaveAccessibleName(
      "Earlier, 12:00 am to 5:00 am. Nothing open this week. Show these hours.",
    );
    expect(cellButton(SESSION[0])).toHaveAttribute(
      "data-slot-state",
      "thisEvent",
    );
  });

  it("moves focus to the session's cell", () => {
    ownSessionOutsideHours();
    renderGrid();
    fireEvent.click(items()[0]);
    expect(document.activeElement).toBe(cellButton(SESSION[0]));
  });

  it("jumps from the month view by going back to the week", () => {
    ownSessionOutsideHours();
    renderGrid();
    fireEvent.click(screen.getByRole("button", { name: "Month" }));
    expect(screen.queryByRole("grid")).toBeNull();

    fireEvent.click(items()[0]);
    expect(document.activeElement).toBe(cellButton(SESSION[0]));
  });

  it("renders nothing when no session of this booking needs attention", () => {
    renderGrid();
    expect(section()).toBeNull();
  });

  it("leaves another booking's uncovered session to the grid", () => {
    calendarData.serverCells = uncovered();
    renderGrid();
    expect(section()).toBeNull();
    expect(cellButton(SESSION[0])).toHaveAttribute(
      "data-slot-state",
      "needsAttention",
    );
  });
});

describe("UnifiedCalendar saved picks", () => {
  const KEY = "scheduling-picks:consultation:consultation-1";
  const atoms = (...starts: number[]) =>
    starts.map((start) => ({
      startTime: new Date(start),
      endTime: new Date(start + ATOM),
      isAvailable: true,
      isBooked: false,
    }));
  const stored = () => {
    const raw = window.sessionStorage.getItem(KEY);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  };
  const store = (starts: number[]) =>
    window.sessionStorage.setItem(
      KEY,
      JSON.stringify({
        starts: starts.map((start) => new Date(start).toISOString()),
        outsideHours: false,
      }),
    );
  const restored = () =>
    (
      (allocation.setSelectedSlots as Mock).mock.calls[0]?.[0] as
        { startTime: Date }[] | undefined
    )?.map((slot) => slot.startTime.getTime());

  beforeEach(() => {
    // The week Sun 9 to Sat 15 Jun is loaded, with this booking's own sessions.
    calendarData.cellsWindow = { startMs: at(9, 0), endMs: at(16, 0) };
    calendarData.eventSlotsLoaded = true;
  });

  it("keeps the picks for the tab as ISO UTC instants, keyed by the booking", () => {
    allocation.selectedSlots = atoms(at(12, 10), at(12, 10, 30));
    renderGrid();
    expect(stored()).toEqual({
      starts: [
        new Date(at(12, 10)).toISOString(),
        new Date(at(12, 10, 30)).toISOString(),
      ],
      outsideHours: false,
    });
  });

  it("clears the draft once nothing is picked, as after a save or Clear", () => {
    allocation.selectedSlots = atoms(at(12, 10), at(12, 10, 30));
    const view = renderGrid();
    expect(stored()).not.toBeNull();

    allocation = { ...allocation, selectedSlots: [] };
    view.rerender(gridElement());
    expect(stored()).toBeNull();
  });

  it("clears the draft and the picks on Cancel", () => {
    allocation.selectedSlots = atoms(at(12, 10), at(12, 10, 30));
    const onClose = vi.fn();
    renderGrid({ showAllocationButtons: true, onClose });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(stored()).toBeNull();
    expect(allocation.clearSlots).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("restores the picks that are still free and says how many were dropped", () => {
    // 10:00 to 11:00 is still open; 13:00 to 14:00 was booked meanwhile.
    const cells = openDays();
    cells.set(at(12, 13, 30), {
      ...(cells.get(at(12, 13, 30)) as ServerCell),
      bookingStatus: "fully-booked",
    });
    calendarData.serverCells = cells;
    store([at(12, 10), at(12, 10, 30), at(12, 13), at(12, 13, 30)]);
    renderGrid();

    expect(restored()).toEqual([at(12, 10), at(12, 10, 30)]);
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "1 saved pick was dropped",
        description:
          "That time is no longer free. Your other pick is back on the grid.",
      }),
    );
  });

  it("restores once, and says so once, when React runs its effects twice", () => {
    const cells = openDays();
    cells.set(at(12, 13), {
      ...(cells.get(at(12, 13)) as ServerCell),
      bookingStatus: "fully-booked",
    });
    calendarData.serverCells = cells;
    store([at(12, 10), at(12, 10, 30), at(12, 13), at(12, 13, 30)]);
    render(<React.StrictMode>{gridElement()}</React.StrictMode>);
    expect(allocation.setSelectedSlots).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it("restores quietly when every pick is still free", () => {
    store([at(12, 10), at(12, 10, 30)]);
    renderGrid();
    expect(restored()).toEqual([at(12, 10), at(12, 10, 30)]);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("keeps a pick in a week that is not loaded yet, to be checked when it is shown", () => {
    store([at(19, 10), at(19, 10, 30)]);
    renderGrid();
    expect(restored()).toEqual([at(19, 10), at(19, 10, 30)]);
  });

  it("waits for this booking's own sessions before judging the draft", () => {
    calendarData.eventSlotsLoaded = false;
    store([at(12, 10), at(12, 10, 30)]);
    renderGrid();
    expect(allocation.setSelectedSlots).not.toHaveBeenCalled();
    // And the stored draft is not overwritten by the empty selection.
    expect(stored()).not.toBeNull();
  });

  it("brings back picks placed outside the hours with the switch on, only where it is offered", () => {
    // A mentorship: a 1:1 this far ahead is past its booking horizon.
    const plan: Partial<UnifiedCalendarProps> = {
      eventType: "mentorship",
      eventId: "subscription-1",
      sessionDurationInHours: 1,
    };
    // 12:00 to 13:00 on Wed 12 Jun is the closed lunch hour.
    const storeOutside = () =>
      window.sessionStorage.setItem(
        "scheduling-picks:mentorship:subscription-1",
        JSON.stringify({
          starts: [at(12, 12), at(12, 12, 30)].map((start) =>
            new Date(start).toISOString(),
          ),
          outsideHours: true,
        }),
      );

    storeOutside();
    const view = renderGrid({ ...plan, outsideHoursAllowed: true });
    expect(restored()).toEqual([at(12, 12), at(12, 12, 30)]);
    // Once the hook holds the restored picks, they are known to sit on closed time.
    allocation.selectedSlots = [at(12, 12), at(12, 12, 30)].map((start) => ({
      startTime: new Date(start),
      endTime: new Date(start + ATOM),
      isAvailable: true,
      isBooked: false,
    }));
    view.rerender(gridElement({ ...plan, outsideHoursAllowed: true }));
    expect(allocationOptions.allowOverride).toBe(true);
    view.unmount();
    allocation.selectedSlots = [];

    (allocation.setSelectedSlots as Mock).mockClear();
    storeOutside();
    renderGrid(plan);
    expect(restored()).toEqual([]);
    expect(allocationOptions.allowOverride).toBeUndefined();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "1 saved pick was dropped" }),
    );
  });

  it("treats a restored pick in a week not loaded as unverified: the override goes with it, the switch does not remove it", () => {
    const plan: Partial<UnifiedCalendarProps> = {
      eventType: "mentorship",
      eventId: "subscription-1",
      sessionDurationInHours: 1,
      outsideHoursAllowed: true,
    };
    // Thu 20 Jun, a week the grid has not loaded; the switch was on.
    const later = [at(20, 12), at(20, 12, 30)];
    window.sessionStorage.setItem(
      "scheduling-picks:mentorship:subscription-1",
      JSON.stringify({
        starts: later.map((start) => new Date(start).toISOString()),
        outsideHours: true,
      }),
    );
    const view = renderGrid(plan);
    expect(restored()).toEqual(later);
    allocation.selectedSlots = atoms(...later);
    view.rerender(gridElement(plan));
    expect(allocationOptions.allowOverride).toBe(true);

    fireEvent.click(
      screen.getByRole("checkbox", { name: "Place outside my hours" }),
    );
    expect(allocation.removeSlots).not.toHaveBeenCalled();
  });

  it("keeps no draft where the grid does not own the save", () => {
    allocation.selectedSlots = atoms(at(12, 10), at(12, 10, 30));
    renderGrid({ mode: "select" });
    expect(window.sessionStorage).toHaveLength(0);
  });

  describe("what the host is told", () => {
    const onUnsavedPicksChange = vi.fn();
    const told = () =>
      onUnsavedPicksChange.mock.calls[
        onUnsavedPicksChange.mock.calls.length - 1
      ];
    beforeEach(() => onUnsavedPicksChange.mockClear());

    it("follows the picks on one mounted grid: unsaved once picked, not during a save, unsaved again if it fails", () => {
      const view = renderGrid({ onUnsavedPicksChange });
      expect(told()[0]).toBe(false);

      allocation = {
        ...allocation,
        selectedSlots: atoms(at(12, 10), at(12, 10, 30)),
      };
      view.rerender(gridElement({ onUnsavedPicksChange }));
      expect(told()).toEqual([true, true]);

      allocation = { ...allocation, isAllocating: true };
      view.rerender(gridElement({ onUnsavedPicksChange }));
      expect(told()[0]).toBe(false);

      // The save failed: the picks are still there, and still unsaved.
      allocation = { ...allocation, isAllocating: false };
      view.rerender(gridElement({ onUnsavedPicksChange }));
      expect(told()).toEqual([true, true]);
    });

    it("says the picks are not kept when the browser refuses to store them", () => {
      const refuse = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new Error("quota");
        });
      allocation.selectedSlots = atoms(at(12, 10), at(12, 10, 30));
      renderGrid({ onUnsavedPicksChange });
      expect(told()).toEqual([true, false]);
      refuse.mockRestore();
    });
  });
});

/** Open half-hours on Wed 12 Jun from `fromHour` up to `toHour`. */
function openHalfHours(fromHour: number, toHour: number): ServerCell[] {
  const cells: ServerCell[] = [];
  for (let start = at(12, fromHour); start < at(12, toHour); start += ATOM) {
    cells.push(serverCell(start));
  }
  return cells;
}

describe("UnifiedCalendar host-only states", () => {
  const BOOKING = {
    id: "appt-1",
    type: "CONSULTATION",
    title: "Spanish B1",
    with: "Charlotte Reid",
  };

  describe.each([
    {
      key: "needsAttention",
      cellFlag: "outsidePublishedHours",
      fill: "bg-slot-alert-fill",
      icon: "warning",
    },
    {
      key: "onHold",
      cellFlag: "onHold",
      fill: "bg-slot-flux-fill",
      icon: "hourglass",
    },
  ] as const)("$key", ({ key, cellFlag, fill, icon }) => {
    const label = SLOT_STATUS_TOKENS[key].label;

    /** An open morning and one flagged hour, 13:00 to 14:00. */
    function renderFlagged(): Element[] {
      calendarData.serverCells = cellMap([
        ...openHalfHours(9, 12),
        ...[at(12, 13), at(12, 13, 30)].map((start) =>
          serverCell(start, {
            bookingStatus: "fully-booked",
            overlappingAppointments: [BOOKING],
            [cellFlag]: true,
          }),
        ),
      ]);
      renderGrid();
      return Array.from(
        screen.getByRole("grid").querySelectorAll(`[data-slot-state='${key}']`),
      );
    }

    it("names the cells and draws one block in its family, with its glyph and the booking's title", () => {
      const cells = renderFlagged();
      expect(cells).toHaveLength(2);
      for (const cell of cells) {
        expect(cell.getAttribute("aria-label")).toMatch(
          new RegExp(`^${label} · Wed`),
        );
        expect(cell).toHaveAttribute("aria-disabled", "true");
      }
      const blocks = screen
        .getByTestId("grid-blocks")
        .querySelectorAll(`[data-block-state='${key}']`);
      expect(blocks).toHaveLength(1);
      expect(blocks[0].textContent).toContain("Spanish B1");
      expect(blocks[0].className).toContain(fill);
      expect(
        blocks[0].querySelector(`[data-slot-icon='${icon}']`),
      ).not.toBeNull();
    });

    it("cannot be picked: a click places nothing and says the time is booked", () => {
      fireEvent.click(renderFlagged()[0]);
      expect(allocation.toggleSlot).not.toHaveBeenCalled();
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          description: "This slot is already booked. Try another time.",
        }),
      );
    });
  });
});

describe("UnifiedCalendar learner's grid", () => {
  const onPainted = vi.fn();
  // 09:00–10:00 open, 10:00–11:00 booked, 11:00 too soon, 11:30 limit reached.
  const RUN = [at(12, 10), at(12, 10, 30), at(12, 11), at(12, 11, 30)];

  function renderFor(surface: "learner" | "host"): void {
    onPainted.mockClear();
    calendarData.serverCells = cellMap([
      ...openHalfHours(9, 10),
      serverCell(RUN[0], { bookingStatus: "fully-booked" }),
      serverCell(RUN[1], { bookingStatus: "fully-booked" }),
      serverCell(RUN[2], { tooSoon: true }),
      serverCell(RUN[3], { limitReached: true }),
    ]);
    renderGrid({
      mode: surface === "host" ? "allocate" : "select",
      onPaintedKeysChange: onPainted,
    });
  }

  const attributeOf = (name: string, starts: number[]) =>
    starts.map((start) => cellButton(start).getAttribute(name));
  const lastPainted = () =>
    onPainted.mock.calls[onPainted.mock.calls.length - 1];

  it("paints a learner one not-available run across booked, too soon and limit reached", () => {
    renderFor("learner");
    const run = RUN.map(cellButton);

    for (const cell of run) {
      expect(cell).toHaveAttribute("data-slot-paint", "notAvailable");
      expect(cell.className).toContain("bg-slot-not-available-fill");
      expect(cell).toHaveAttribute("aria-disabled", "true");
    }
    // One look, so one run: a single glyph, and no border between its cells.
    expect(
      run.map((cell) => cell.querySelectorAll("[data-slot-icon]").length),
    ).toEqual([1, 0, 0, 0]);
    expect(
      run[0].querySelector("[data-slot-icon]")?.getAttribute("data-slot-icon"),
    ).toBe("minus");
    for (const cell of run.slice(1)) {
      expect(cell.className).toContain("border-t-0");
    }
    expect(
      screen.getByTestId("grid-blocks").querySelectorAll("[data-block-state]"),
    ).toHaveLength(0);
  });

  it("keeps each cell's own state, name and reason for the learner", () => {
    renderFor("learner");

    expect(attributeOf("data-slot-state", [RUN[0], RUN[2], RUN[3]])).toEqual([
      "fullyBooked",
      "tooSoon",
      "limitReached",
    ]);
    expect(cellButton(RUN[0]).getAttribute("aria-label")).toMatch(
      /^Booked · Wed/,
    );
    expect(cellButton(RUN[2]).getAttribute("aria-label")).toMatch(
      /^Too soon · Wed/,
    );
    expect(cellButton(RUN[2]).getAttribute("title")).toContain(
      SLOT_STATUS_TOKENS.tooSoon.hint,
    );
    expect(cellButton(RUN[3]).getAttribute("title")).toContain(
      SLOT_STATUS_TOKENS.limitReached.hint,
    );
  });

  it("leaves open time open and pickable for the learner", () => {
    renderFor("learner");
    const open = cellButton(at(12, 9));

    expect(open).toHaveAttribute("data-slot-paint", "available");
    expect(open.className).toContain("bg-slot-open-fill");
    expect(open).not.toHaveAttribute("aria-disabled");
    fireEvent.click(open);
    expect(allocation.toggleSlot).toHaveBeenCalledTimes(1);
  });

  it("answers a learner's click on a collapsed cell with that cell's own reason", () => {
    renderFor("learner");

    fireEvent.click(cellButton(RUN[2]));
    expect(toastMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Too soon" }),
    );
    fireEvent.click(cellButton(RUN[3]));
    expect(toastMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Limit reached" }),
    );
    expect(allocation.toggleSlot).not.toHaveBeenCalled();
  });

  it("reports the looks painted, so the learner's legend lists Not available once", () => {
    renderFor("learner");
    const [keys, counts] = lastPainted();

    expect(keys.has("notAvailable")).toBe(true);
    for (const key of ["fullyBooked", "tooSoon", "limitReached"]) {
      expect(keys.has(key)).toBe(false);
    }
    expect(counts.get("notAvailable")).toBe(4);
    expect(counts.get("available")).toBe(2);
  });

  it("paints a host every state apart, as resolved", () => {
    renderFor("host");

    expect(attributeOf("data-slot-paint", [RUN[0], RUN[2], RUN[3]])).toEqual([
      "fullyBooked",
      "tooSoon",
      "limitReached",
    ]);
    expect(
      cellButton(RUN[2]).querySelector("[data-slot-icon='clock']"),
    ).not.toBeNull();
    expect(
      cellButton(RUN[3]).querySelector("[data-slot-icon='ban']"),
    ).not.toBeNull();
    expect(
      screen
        .getByTestId("grid-blocks")
        .querySelectorAll("[data-block-state='fullyBooked']"),
    ).toHaveLength(1);
    const [keys] = lastPainted();
    expect(keys.has("fullyBooked")).toBe(true);
    expect(keys.has("notAvailable")).toBe(false);
  });
});

describe("UnifiedCalendar proposed times", () => {
  const proposal = (startMs: number, name = "Charlotte Reed") => ({
    startMs,
    endMs: startMs + 2 * ATOM,
    title: "Career chat",
    to: name,
  });
  const outline = () =>
    Array.from(
      screen.getByTestId("grid-blocks").querySelectorAll("[data-proposed]"),
    );

  it("outlines the time, names who it was offered to, and leaves it free to pick", () => {
    calendarData.proposals = [proposal(at(12, 10))];
    renderGrid();

    expect(outline().map((piece) => piece.textContent)).toEqual([
      "Proposed to Charlotte Reed · 10:00 am – 11:00 am",
    ]);
    const cell = cellButton(at(12, 10));
    expect(cell).toHaveAttribute("data-slot-state", "available");
    expect(cell.getAttribute("aria-label")).toMatch(
      /^Open · Proposed to Charlotte Reed · Wed/,
    );
    expect(cell.title).toContain("It isn't held, so you can still pick it.");
    fireEvent.click(cell);
    expect(allocation.toggleSlot).toHaveBeenCalledTimes(1);
    // Inside the open hours the grid says it; no second line above.
    expect(screen.queryByTestId("proposed-outside-hours")).toBeNull();
  });

  it("is an outline without words over time that is taken since", () => {
    const cells = openDays();
    for (const startMs of [at(12, 10), at(12, 10, 30)]) {
      cells.set(
        startMs,
        serverCell(startMs, { bookingStatus: "fully-booked" }),
      );
    }
    calendarData.serverCells = cells;
    calendarData.proposals = [proposal(at(12, 10))];
    renderGrid();
    expect(outline().map((piece) => piece.textContent)).toEqual([""]);
  });

  it("says in one line above the grid which proposed times are outside the open hours", () => {
    calendarData.proposals = [
      proposal(at(12, 6)),
      proposal(at(13, 10), "Priya Shah"),
      // Another week's proposal belongs to that week's view.
      proposal(at(20, 6)),
    ];
    renderGrid();
    expect(screen.getByTestId("proposed-outside-hours")).toHaveTextContent(
      "Proposed outside your open hours: Wed, 12 Jun · 6:00 am – 7:00 am to Charlotte Reed; Thu, 13 Jun · 10:00 am – 11:00 am to Priya Shah. They aren't held.",
    );
  });

  it("a learner's grid asks for no proposals", () => {
    renderGrid({ mode: "select", showExpertLegend: false });
    expect(calendarOptions.showProposals).toBe(false);
    renderGrid({ mode: "select", showExpertLegend: true });
    expect(calendarOptions.showProposals).toBe(true);
  });
});
