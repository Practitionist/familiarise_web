/**
 * A poll that turns a picked time busy paints it "Just taken" for the render
 * that reveals it, then drops the whole session from the selection and says
 * so — instead of keeping a green "Selected" cell that only a 409 exposes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, render } from "@testing-library/react";

import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";
import type { SlotStatusKey } from "@/lib/scheduling/interval-status-tokens";
import type { ServerCell } from "@/lib/scheduling/week-grid-model";

const ATOM = vi.hoisted(() => 30 * 60 * 1000);
const T = Math.ceil((Date.now() + 2 * 24 * 60 * 60 * 1000) / ATOM) * ATOM;

const mockToast = vi.hoisted(() => vi.fn());
const mockRemoveSlots = vi.hoisted(() => vi.fn());
let mockInitialSelection: CalendarInterval[] = vi.hoisted(() => []);
let mockIsAllocating = vi.hoisted(() => false);
let mockCalendarData: Record<string, unknown> = vi.hoisted(() => ({}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock("@/hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => mockCalendarData,
}));

vi.mock("@/hooks/scheduling/useScheduling", async () => {
  const ReactInMock: typeof React =
    await vi.importActual<typeof import("react")>("react");
  return {
    earliestSelectedSlot: (slots: CalendarInterval[]) => slots[0] ?? null,
    useEventSlotAllocation: () => {
      const [selectedSlots, setSelectedSlots] =
        ReactInMock.useState(mockInitialSelection);
      const removeSlots = ReactInMock.useCallback(
        (drop: CalendarInterval[]) => {
          mockRemoveSlots(drop);
          const gone = new Set(drop.map((slot) => slot.startTime.getTime()));
          setSelectedSlots((current) =>
            current.filter((slot) => !gone.has(slot.startTime.getTime())),
          );
        },
        [],
      );
      return {
        selectedSlots,
        isAllocating: mockIsAllocating,
        allocationError: null,
        isValid: true,
        validationErrors: [],
        requiredSlots: 2,
        toggleSlot: vi.fn(),
        clearSlots: vi.fn(),
        removeSlots,
        manualAllocate: vi.fn(),
        autoAllocate: vi.fn(),
        partialOffer: null,
        dismissPartialOffer: vi.fn(),
        slotLimits: { slotsPerSession: 2, maxSlots: 2, totalSessions: 1 },
      };
    },
  };
});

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

function calendarData(cells: ServerCell[], eventSlotsFailed = false) {
  return {
    consultantDetails: { id: "c1", name: "Ada", timezone: "Asia/Kolkata" },
    serverCells: new Map(cells.map((c) => [c.startMs, c])),
    cellsWindow: {
      startMs: T - 4 * 24 * 60 * 60 * 1000,
      endMs: T + 4 * 24 * 60 * 60 * 1000,
    },
    availableSlots: [],
    eventSlots: [],
    eventTentativeSlots: [],
    weeklyConfirmedCallCounts: {},
    eventOccurrences: [],
    subscriptionMeta: null,
    quota: null,
    loading: false,
    refreshing: false,
    error: null,
    eventSlotsFailed,
    availabilityFreshness: { freshness: "fresh", label: null, failed: false },
    refetch: vi.fn(),
    refetchAvailability: vi.fn(() => Promise.resolve()),
    refetchEventSlots: vi.fn(() => Promise.resolve()),
  };
}

const slot = await vi.hoisted(async () => {
  const { CalendarInterval } = await import("@/lib/scheduling/calendarUtils");
  return (startMs: number): CalendarInterval => ({
    startTime: new Date(startMs),
    endTime: new Date(startMs + ATOM),
    isAvailable: true,
    isBooked: false,
  });
});

function renderCalendar(onPainted: (keys: ReadonlySet<SlotStatusKey>) => void) {
  return render(
    <UnifiedCalendar
      consultantId="c1"
      eventType="consultation"
      durationInHours={1}
      mode="select"
      viewerZone="Asia/Kolkata"
      focus={{ at: new Date(T), precision: "session" }}
      onPaintedKeysChange={onPainted}
    />,
  );
}

beforeEach(() => {
  mockToast.mockReset();
  mockRemoveSlots.mockReset();
  mockInitialSelection = [slot(T), slot(T + ATOM)];
  mockIsAllocating = false;
});

describe("a picked time that a poll shows taken", () => {
  it("paints Just taken once, then drops the whole session and says so", () => {
    const painted: SlotStatusKey[][] = [];
    mockCalendarData = calendarData([
      cell(T, "available"),
      cell(T + ATOM, "available"),
    ]);
    const view = renderCalendar((keys) => painted.push([...keys]));
    expect(painted.at(-1)).toContain("selected");
    expect(painted.flat()).not.toContain("justTaken");

    mockCalendarData = calendarData([
      cell(T, "fully-booked"),
      cell(T + ATOM, "available"),
    ]);
    act(() => {
      view.rerender(
        <UnifiedCalendar
          consultantId="c1"
          eventType="consultation"
          durationInHours={1}
          mode="select"
          viewerZone="Asia/Kolkata"
          focus={{ at: new Date(T), precision: "session" }}
          onPaintedKeysChange={(keys) => painted.push([...keys])}
        />,
      );
    });

    // The revealing render painted it...
    expect(painted.some((keys) => keys.includes("justTaken"))).toBe(true);
    // ...then the session (both half-hours) left the selection.
    expect(mockRemoveSlots).toHaveBeenCalledTimes(1);
    expect(
      mockRemoveSlots.mock.calls[0][0].map((s: CalendarInterval) =>
        s.startTime.getTime(),
      ),
    ).toEqual([T, T + ATOM]);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "One of your chosen times was just taken",
      }),
    );
    const last = painted.at(-1) ?? [];
    expect(last).not.toContain("justTaken");
    expect(last).not.toContain("selected");
    // A learner's surface: the booked time is painted, and reported, as "Not available".
    expect(last).toContain("notAvailable");
    expect(last).not.toContain("fullyBooked");
  });

  it("leaves a selection outside the fetched window alone", () => {
    mockInitialSelection = [slot(T + 30 * 24 * 60 * 60 * 1000)];
    mockCalendarData = calendarData([cell(T, "fully-booked")]);
    renderCalendar(() => {});
    expect(mockRemoveSlots).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("is not judged while a save is in flight", () => {
    mockIsAllocating = true;
    mockCalendarData = calendarData([
      cell(T, "fully-booked"),
      cell(T + ATOM, "available"),
    ]);
    renderCalendar(() => {});
    expect(mockRemoveSlots).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("is not judged while this booking's own sessions failed to load", () => {
    mockCalendarData = calendarData(
      [cell(T, "fully-booked"), cell(T + ATOM, "available")],
      true,
    );
    renderCalendar(() => {});
    expect(mockRemoveSlots).not.toHaveBeenCalled();
  });
});
