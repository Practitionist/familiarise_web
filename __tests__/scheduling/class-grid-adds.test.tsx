/**
 * A class with some sessions scheduled and some missing takes only the missing
 * ones on the grid: the tray counts against the plan's total, the hook is asked
 * for what is missing, and a scheduled session is not a time to pick. A whole
 * class is planned again from all its sessions, as before.
 */
import React from "react";
import { fireEvent, render } from "@testing-library/react";

import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";
import type { ServerCell } from "@/lib/scheduling/week-grid-model";
import { classSaveAdds } from "@/lib/booking/allocation/counts";

const ATOM = 30 * 60 * 1000;
const HOUR = 2 * ATOM;
const DAY = 24 * HOUR;
// Wed 18 Nov 2026, 10:00 in Asia/Kolkata.
const NOW = Date.UTC(2026, 10, 18, 4, 30);
// Tue 24 Nov and Thu 26 Nov, 10:00–11:00 in Asia/Kolkata.
const FIRST = Date.UTC(2026, 10, 24, 4, 30);
const SECOND = Date.UTC(2026, 10, 26, 4, 30);

const mockToast = jest.fn();
const mockToggleSlot = jest.fn();
const mockAllocationOptions = jest.fn();
let mockCalendarData: Record<string, unknown> = {};

jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

jest.mock("@/hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => mockCalendarData,
}));

jest.mock("@/hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: (slots: CalendarInterval[]) => slots[0] ?? null,
  useEventSlotAllocation: (options: {
    maxTotalCalls?: number;
    pastConfirmedSlotCount?: number;
  }) => {
    mockAllocationOptions(options);
    const sessions = options.maxTotalCalls ?? 0;
    return {
      selectedSlots: [],
      isAllocating: false,
      allocationError: null,
      isValid: true,
      validationErrors: [],
      requiredSlots: sessions * 2 - (options.pastConfirmedSlotCount ?? 0),
      toggleSlot: mockToggleSlot,
      clearSlots: jest.fn(),
      removeSlots: jest.fn(),
      manualAllocate: jest.fn(),
      autoAllocate: jest.fn(),
      partialOffer: null,
      dismissPartialOffer: jest.fn(),
      canAddSlot: () => true,
      slotLimits: {
        slotsPerSession: 2,
        maxSlots: sessions * 2,
        totalSessions: sessions,
      },
    };
  },
}));

import { UnifiedCalendar } from "@/components/scheduling/UnifiedCalendar";

function cell(
  startMs: number,
  bookingStatus: ServerCell["bookingStatus"],
): ServerCell {
  return {
    startMs,
    endMs: startMs + ATOM,
    bookingStatus,
    tooSoon: false,
    limitReached: false,
    overlappingAppointments: [],
  };
}

const atom = (startMs: number): CalendarInterval => ({
  startTime: new Date(startMs),
  endTime: new Date(startMs + ATOM),
  isAvailable: true,
  isBooked: true,
});

function session(id: string, startMs: number) {
  return {
    id,
    startsAt: new Date(startMs).toISOString(),
    endsAt: new Date(startMs + HOUR).toISOString(),
    completionStatus: "SCHEDULED",
    isTentative: false,
    deletedAt: null,
  };
}

/** The grid's data for a class holding `starts` as scheduled sessions. */
function calendarData(starts: number[]) {
  const cells = [
    cell(FIRST, "fully-booked"),
    cell(FIRST + ATOM, "fully-booked"),
    cell(FIRST + HOUR, "available"),
    cell(FIRST + HOUR + ATOM, "available"),
    cell(SECOND, "fully-booked"),
    cell(SECOND + ATOM, "fully-booked"),
  ];
  return {
    consultantDetails: { id: "c1", name: "Hannah", timezone: "Asia/Kolkata" },
    serverCells: new Map(cells.map((c) => [c.startMs, c])),
    cellsWindow: {
      startMs: Date.UTC(2026, 10, 21, 18, 30),
      endMs: Date.UTC(2026, 10, 28, 18, 30),
    },
    availableSlots: [],
    eventSlots: starts.flatMap((start) => [atom(start), atom(start + ATOM)]),
    eventTentativeSlots: [],
    eventOccurrences: starts.map((start, i) => session(`occ-${i}`, start)),
    subscriptionMeta: null,
    quota: null,
    leadMs: null,
    loading: false,
    refreshing: false,
    error: null,
    eventSlotsFailed: false,
    availabilityFreshness: { freshness: "fresh", label: null, failed: false },
    refetch: jest.fn(),
    refetchAvailability: jest.fn(() => Promise.resolve()),
    refetchEventSlots: jest.fn(() => Promise.resolve()),
  };
}

function renderClassGrid() {
  return render(
    <UnifiedCalendar
      consultantId="c1"
      eventType="class"
      eventId="class-1"
      sessionDurationInHours={1}
      sessionsPerWeek={2}
      totalSessions={4}
      mode="allocate"
      viewerZone="Asia/Kolkata"
      focus={{ at: new Date(FIRST), precision: "session" }}
      allowedStart={new Date(FIRST)}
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

beforeAll(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: [
      "queueMicrotask",
      "setImmediate",
      "nextTick",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ],
  });
});

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  mockToast.mockReset();
  mockToggleSlot.mockReset();
  mockAllocationOptions.mockReset();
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

describe("a class with nothing scheduled", () => {
  it("asks for the whole plan", () => {
    mockCalendarData = calendarData([]);
    const { container } = renderClassGrid();

    expect(lastOptions().maxTotalCalls).toBe(4);
    expect(trayOf(container)).toContain("0 picked · 4 to go (1 hour each)");
  });
});
