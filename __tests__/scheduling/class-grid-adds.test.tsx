/**
 * A class with some sessions scheduled and some missing takes only the missing
 * ones on the grid: the tray counts against the plan's total, the hook is asked
 * for what is missing, and a scheduled session is not a time to pick. A whole
 * class is planned again from all its sessions, as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render } from "@testing-library/react";

import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";
import {
  classSaveAdds,
  resolveAllocationModeAndPastSlots,
} from "@/lib/booking/allocation/counts";
import type { AppointmentWithSlots } from "@/lib/booking/allocation/types";
import type { EventConfig } from "@/utils/scheduling-engine/types";
import { freezeDateAt } from "../fixtures/frozen-date";
import { ATOM, cellMap, serverCell } from "../fixtures/grid-cells";
import {
  allocationAtRest,
  calendarAtRest,
} from "../fixtures/unified-calendar-world";

const HOUR = 2 * ATOM;
const DAY = 24 * HOUR;
// Wed 18 Nov 2026, 10:00 in Asia/Kolkata.
const NOW = "2026-11-18T04:30:00.000Z";
// Tue 24 Nov and Thu 26 Nov, 10:00–11:00 in Asia/Kolkata.
const FIRST = Date.UTC(2026, 10, 24, 4, 30);
const SECOND = Date.UTC(2026, 10, 26, 4, 30);

const mockToast = vi.hoisted(() => vi.fn());
const mockToggleSlot = vi.hoisted(() => vi.fn());
const mockAllocationOptions = vi.hoisted(() => vi.fn());
const mockPicks = vi.hoisted(() => ({ current: [] as CalendarInterval[] }));
let mockCalendarData: Record<string, unknown> = vi.hoisted(() => ({}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock("@/hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => mockCalendarData,
}));

vi.mock("@/hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: (slots: CalendarInterval[]) => slots[0] ?? null,
  useEventSlotAllocation: (options: {
    maxTotalCalls?: number;
    pastConfirmedSlotCount?: number;
  }) => {
    mockAllocationOptions(options);
    const sessions = options.maxTotalCalls ?? 0;
    return allocationAtRest({
      selectedSlots: mockPicks.current,
      requiredSlots: sessions * 2 - (options.pastConfirmedSlotCount ?? 0),
      toggleSlot: mockToggleSlot,
      slotLimits: {
        slotsPerSession: 2,
        maxSlots: sessions * 2,
        totalSessions: sessions,
      },
    });
  },
}));

import { UnifiedCalendar } from "@/components/scheduling/UnifiedCalendar";

/** The grid's data for a class holding `starts` as scheduled sessions. */
function calendarData(starts: number[]) {
  const booked = { bookingStatus: "fully-booked" } as const;
  return calendarAtRest({
    expertDetails: { id: "c1", name: "Hannah", timezone: "Asia/Kolkata" },
    serverCells: cellMap([
      serverCell(FIRST, booked),
      serverCell(FIRST + ATOM, booked),
      serverCell(FIRST + HOUR),
      serverCell(FIRST + HOUR + ATOM),
      serverCell(SECOND, booked),
      serverCell(SECOND + ATOM, booked),
    ]),
    cellsWindow: {
      startMs: Date.UTC(2026, 10, 21, 18, 30),
      endMs: Date.UTC(2026, 10, 28, 18, 30),
    },
    eventSlots: starts.flatMap((start) =>
      [start, start + ATOM].map((startMs) => ({
        startTime: new Date(startMs),
        endTime: new Date(startMs + ATOM),
        isAvailable: true,
        isBooked: true,
      })),
    ),
    eventOccurrences: starts.map((start, i) => ({
      id: `occ-${i}`,
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(start + HOUR).toISOString(),
      completionStatus: "SCHEDULED",
      isTentative: false,
      deletedAt: null,
    })),
  });
}

function renderClassGrid(
  focusAt = new Date(FIRST),
  allowedStart = new Date(FIRST),
) {
  return render(
    <UnifiedCalendar
      expertId="c1"
      eventType="class"
      eventId="class-1"
      sessionDurationInHours={1}
      sessionsPerWeek={2}
      totalSessions={4}
      mode="allocate"
      viewerZone="Asia/Kolkata"
      focus={{ at: focusAt, precision: "session" }}
      allowedStart={allowedStart}
      allowedEnd={new Date(FIRST + 30 * DAY)}
    />,
  );
}

function cellAt(container: HTMLElement, startMs: number): HTMLElement {
  const found = container.querySelector(
    `[data-slot-start="${new Date(startMs).toISOString()}"]`,
  );
  if (!(found instanceof HTMLElement)) throw new Error("cell not rendered");
  return found;
}

const trayOf = (container: HTMLElement): string =>
  container.querySelector('[data-testid="session-tray"]')?.textContent ?? "";

/** What the grid last asked the selection hook for. */
function lastOptions() {
  const calls = mockAllocationOptions.mock.calls;
  return calls[calls.length - 1][0] as {
    maxTotalCalls?: number;
    pastConfirmedSlotCount?: number;
  };
}

beforeEach(() => {
  freezeDateAt(NOW);
  mockToast.mockReset();
  mockToggleSlot.mockReset();
  mockAllocationOptions.mockReset();
  mockPicks.current = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a class with two of its four sessions scheduled", () => {
  beforeEach(() => {
    mockCalendarData = calendarData([FIRST, SECOND]);
  });

  it("asks for the two that are missing, which the server takes as an add", () => {
    renderClassGrid();

    const { maxTotalCalls, pastConfirmedSlotCount } = lastOptions();
    expect(maxTotalCalls).toBe(2);
    expect(pastConfirmedSlotCount).toBe(0);
    // The only count the grid's Save sends is the one the server adds.
    expect(
      classSaveAdds({
        savedSessions: 2,
        planAtoms: 8,
        replanAtoms: 8,
        slotsPerCall: 2,
        pickedAtoms: (maxTotalCalls ?? 0) * 2,
      }),
    ).toBe(true);
  });

  it("counts the tray against the plan's four, and says where new sessions may start", () => {
    const { container } = renderClassGrid();
    const tray = trayOf(container);

    expect(tray).toContain("2 of 4 scheduled · pick 2 more (1 hour each)");
    expect(tray).toContain("2 of 4 placed");
    expect(tray).toContain(
      "This class's dates start at its first scheduled session",
    );
    expect(tray).toContain("A new session can't be placed before it.");
  });

  it("a scheduled session is not a time to pick, and says why", () => {
    const { container } = renderClassGrid();
    const scheduled = cellAt(container, FIRST);
    expect(scheduled.getAttribute("data-slot-state")).toBe("thisEvent");
    expect(scheduled.getAttribute("aria-disabled")).toBe("true");

    fireEvent.click(scheduled);

    expect(mockToggleSlot).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Already scheduled",
        description: expect.stringContaining("weekly pattern"),
      }),
    );
  });

  it("a free time beside it is picked as a new session", () => {
    const { container } = renderClassGrid();

    fireEvent.click(cellAt(container, FIRST + HOUR));

    expect(mockToast).not.toHaveBeenCalled();
    expect(mockToggleSlot).toHaveBeenCalledTimes(1);
    expect(
      mockToggleSlot.mock.calls[0][1].map((slot: CalendarInterval) =>
        slot.startTime.getTime(),
      ),
    ).toEqual([FIRST + HOUR, FIRST + HOUR + ATOM]);
  });
});

describe("a class with all four sessions scheduled", () => {
  beforeEach(() => {
    mockCalendarData = calendarData([
      FIRST,
      SECOND,
      FIRST + 7 * DAY,
      SECOND + 7 * DAY,
    ]);
  });

  it("is planned again from all four, which the server takes as a re-plan", () => {
    const { container } = renderClassGrid();

    const { maxTotalCalls } = lastOptions();
    expect(maxTotalCalls).toBe(4);
    expect(
      classSaveAdds({
        savedSessions: 4,
        planAtoms: 8,
        replanAtoms: 8,
        slotsPerCall: 2,
        pickedAtoms: (maxTotalCalls ?? 0) * 2,
      }),
    ).toBe(false);
    expect(cellAt(container, FIRST).getAttribute("aria-disabled")).toBeNull();
    expect(trayOf(container)).not.toContain("first scheduled session");
  });
});

describe("a whole class that has begun", () => {
  const DONE = FIRST - 14 * DAY;
  // Today at 20:00 in Asia/Kolkata, ten hours after NOW.
  const TONIGHT = Date.parse(NOW) + 10 * HOUR;

  it("asks for what the server asks for: all but the sessions given or starting within a day", () => {
    const starts = [DONE, TONIGHT, FIRST, SECOND];
    mockCalendarData = calendarData(starts);
    const { container } = renderClassGrid();

    const { maxTotalCalls, pastConfirmedSlotCount } = lastOptions();
    const asked = (maxTotalCalls ?? 0) * 2 - (pastConfirmedSlotCount ?? 0);
    expect(asked).toBe(4);
    const server = resolveAllocationModeAndPastSlots(
      "class",
      [
        {
          occurrences: starts.map((start) => ({
            startsAt: new Date(start),
            endsAt: new Date(start + HOUR),
            isTentative: false,
            completionStatus: "SCHEDULED",
            deletedAt: null,
          })),
        },
      ] as unknown as AppointmentWithSlots[],
      4,
      false,
      false,
      {
        config: {
          totalSessions: 4,
          sessionsPerWeek: 2,
          sessionDurationInHours: 1,
        } as EventConfig,
        slotsPerCall: 2,
        pickedAtoms: asked,
      },
    );
    expect(server).toMatchObject({
      isTopUp: false,
      isInProgressReallocation: true,
      pastConfirmedSlotCount,
    });
    expect(trayOf(container)).toContain(
      "1 session done, 1 starting within 24 hours · pick 2 more (1 hour each)",
    );
  });

  it("keeps tonight's session off the picks, and says why", () => {
    mockCalendarData = calendarData([DONE, TONIGHT, FIRST, SECOND]);
    const { container } = renderClassGrid(new Date(TONIGHT), new Date(DONE));
    const tonight = cellAt(container, TONIGHT);
    expect(tonight).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(tonight);
    expect(mockToggleSlot).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Session too soon" }),
    );
  });

  it("with nothing given yet, tonight's session is planned again too", () => {
    mockCalendarData = calendarData([TONIGHT, FIRST, SECOND, SECOND + DAY]);
    renderClassGrid();
    expect(lastOptions().pastConfirmedSlotCount).toBe(0);
  });

  it("says so when every session is given or starts within a day", () => {
    mockCalendarData = calendarData([
      DONE,
      DONE + DAY,
      DONE + 2 * DAY,
      TONIGHT,
    ]);
    const { container } = renderClassGrid();
    expect(trayOf(container)).toContain(
      "Every session of this class has been given or starts within 24 hours, so none can be planned again.",
    );
  });
});

describe("the class's first and last day", () => {
  const runOf = (container: HTMLElement) =>
    container.querySelector("[data-chip='run']")?.textContent ?? null;

  it("spans the sessions it keeps and the ones picked", () => {
    mockCalendarData = calendarData([FIRST, SECOND]);
    expect(runOf(renderClassGrid().container)).toBe(
      "First and last session Tue, 24 Nov – Thu, 26 Nov",
    );
    mockPicks.current = [0, ATOM].map((at) => ({
      startTime: new Date(SECOND + 7 * DAY + at),
      endTime: new Date(SECOND + 7 * DAY + at + ATOM),
      isAvailable: true,
      isBooked: false,
    }));
    expect(runOf(renderClassGrid().container)).toBe(
      "First and last session Tue, 24 Nov – Thu, 3 Dec",
    );
  });

  it("is not shown while the class has no dates", () => {
    mockCalendarData = calendarData([]);
    expect(runOf(renderClassGrid().container)).toBeNull();
  });
});

describe("a class with nothing scheduled", () => {
  it("asks for the whole plan", () => {
    mockCalendarData = calendarData([]);
    const { container } = renderClassGrid();

    expect(lastOptions().maxTotalCalls).toBe(4);
    expect(trayOf(container)).toContain("0 picked · 4 to go (1 hour each)");
  });
});
