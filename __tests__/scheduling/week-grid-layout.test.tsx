/**
 * The week grid end to end: the one hidden stretch and its controls, rows that
 * share the frame, busy runs as labelled blocks over named cells, the
 * host-only states and the learner's one look.
 */

jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

jest.mock("../../hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => calendarData,
}));

jest.mock("../../hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: () => null,
  useEventSlotAllocation: () => allocation,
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

const toastMock = jest.fn();
let calendarData: Record<string, unknown>;
let allocation: Record<string, unknown>;

beforeEach(() => {
  toastMock.mockClear();
  calendarData = {
    consultantDetails: { id: "consultant-1", name: "Ada" },
    serverCells: openDays(),
    cellsWindow: null,
    availableSlots: [],
    eventSlots: [],
    eventTentativeSlots: [],
    eventOccurrences: [],
    subscriptionMeta: null,
    quota: null,
    loading: false,
    refreshing: false,
    error: null,
    eventSlotsFailed: false,
    availabilityFreshness: { freshness: "unknown", label: null, failed: false },
    refetch: jest.fn(),
    refetchEventSlots: jest.fn(),
    refetchAvailability: jest.fn(),
  };
  allocation = {
    selectedSlots: [],
    isAllocating: false,
    isValid: true,
    validationErrors: [],
    requiredSlots: 2,
    toggleSlot: jest.fn(),
    clearSlots: jest.fn(),
    removeSlots: jest.fn(),
    manualAllocate: jest.fn(),
    autoAllocate: jest.fn(),
    partialOffer: null,
    dismissPartialOffer: jest.fn(),
    slotLimits: { slotsPerSession: 2, maxSlots: 10, totalSessions: 5 },
    canAddSlot: () => true,
  };
});

function renderGrid(overrides: Partial<UnifiedCalendarProps> = {}) {
  return render(
    <UnifiedCalendar
      consultantId="consultant-1"
      eventType="consultation"
      eventId="consultation-1"
      mode="allocate"
      durationInHours={1}
      viewerZone={ZONE}
      focus={{ at: FOCUS_AT, precision: "session" }}
      {...overrides}
    />,
  );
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
    expect(screen.getByText("Showing 12:00 am to 8:00 am.")).toHaveAttribute(
      "role",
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
    expect(booked[0].textContent).toMatch(/^Spanish B1 · 10:00 am–11:30 am$/);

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
    expect(ghost[0].textContent).toMatch(/^New session · 10:00 am–11:00 am$/);

    fireEvent.click(tenAm);
    const toggleSlot = allocation.toggleSlot as jest.Mock;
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
    expect(ghost?.textContent).toBe("Doesn't fit here");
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
    const removeSlots = allocation.removeSlots as jest.Mock;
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
        consultantId="consultant-1"
        eventType="subscription"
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
      expect.stringMatching(/^Session 1 · Wed,? 12 Jun · 1:00 pm–2:00 pm/),
      expect.stringMatching(/^Session 2 · Wed,? 12 Jun · 2:00 pm–3:00 pm/),
      expect.stringMatching(/^Session 3 · choose a free time on the grid$/),
    ]);

    fireEvent.click(
      within(tray).getByRole("button", { name: /^Remove session 2/ }),
    );
    const removed = (
      (allocation.removeSlots as jest.Mock).mock.calls[0][0] as {
        startTime: Date;
      }[]
    ).map((slot) => slot.startTime.getTime());
    expect(removed).toEqual([at(12, 14), at(12, 14, 30)]);
  });

  it("holds the save actions, and leaves the legend to the Key button", () => {
    render(
      <UnifiedCalendar
        consultantId="consultant-1"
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
        consultantId="consultant-1"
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
        zoneSlot={<span>Zone line</span>}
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
    expect(text).toContain("Zone line");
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
      eventType: "subscription",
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
  const onPainted = jest.fn();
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
