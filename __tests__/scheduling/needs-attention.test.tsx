/**
 * "Needs attention": a booked session outside the published hours. It ranks
 * with booked time, is drawn as a block with the booking's title, says why in
 * its tooltip, and can never be picked.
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
import { fireEvent, render, screen } from "@testing-library/react";

import { UnifiedCalendar } from "@/components/scheduling/UnifiedCalendar";
import { busyTooltip } from "@/components/scheduling/WeekGrid";
import { buildGridBlocks } from "@/lib/scheduling/grid-blocks";
import {
  resolveSlotStatusKey,
  SLOT_STATUS_TOKENS,
} from "@/lib/scheduling/interval-status-tokens";
import {
  atomIsFree,
  atomIsPlaceable,
  describeAtom,
  type AtomContext,
  type ServerCell,
} from "@/lib/scheduling/week-grid-model";
import { cellInstant } from "@/lib/time/grid-zone";

const ATOM = 30 * 60 * 1000;
const ZONE = "America/New_York";
/** Wed 12 Jun 2030: far ahead, no clock change, nothing past. */
const FOCUS_AT = new Date(Date.UTC(2030, 5, 12, 14, 0));
const at = (hour: number, minute = 0) =>
  cellInstant(new Date(2030, 5, 12, 12), hour, minute, ZONE).getTime();

const toastMock = jest.fn();
const toggleSlotMock = jest.fn();
let calendarData: Record<string, unknown>;
let allocation: Record<string, unknown>;

const BOOKING = {
  id: "appt-1",
  type: "CONSULTATION",
  title: "Spanish B1",
  with: "Charlotte Reid",
};

function serverCell(
  startMs: number,
  extra: Partial<ServerCell> = {},
): ServerCell {
  return {
    startMs,
    endMs: startMs + ATOM,
    bookingStatus: "available",
    tooSoon: false,
    limitReached: false,
    overlappingAppointments: [],
    ...extra,
  };
}

const uncovered = (startMs: number) =>
  serverCell(startMs, {
    bookingStatus: "fully-booked",
    overlappingAppointments: [BOOKING],
    outsidePublishedHours: true,
  });

function context(
  cells: ServerCell[],
  extra: Partial<AtomContext> = {},
): AtomContext {
  const none = new Set<number>();
  return {
    serverCells: new Map(cells.map((cell) => [cell.startMs, cell])),
    eventStarts: none,
    tentativeStarts: none,
    selectedStarts: none,
    justTakenStarts: none,
    requestedStarts: none,
    nowMs: at(8),
    ...extra,
  };
}

describe("where needs attention ranks", () => {
  const flags = {
    isSelected: false,
    isThisEventSlot: false,
    isRescheduling: false,
    isBookedForDisplay: true,
    isPartiallyBooked: false,
    isAvailable: false,
    isInPast: false,
    isNeedsAttention: true,
  };

  it("refines booked time", () => {
    expect(resolveSlotStatusKey(flags)).toBe("needsAttention");
    expect(resolveSlotStatusKey({ ...flags, isNeedsAttention: false })).toBe(
      "fullyBooked",
    );
  });

  it("yields to this booking, a session being moved, a pick and just taken", () => {
    expect(resolveSlotStatusKey({ ...flags, isThisEventSlot: true })).toBe(
      "thisEvent",
    );
    expect(resolveSlotStatusKey({ ...flags, isRescheduling: true })).toBe(
      "rescheduling",
    );
    expect(resolveSlotStatusKey({ ...flags, isSelected: true })).toBe(
      "selected",
    );
    expect(
      resolveSlotStatusKey({ ...flags, isSelected: true, isJustTaken: true }),
    ).toBe("justTaken");
  });

  it("means nothing on time that is not booked", () => {
    expect(
      resolveSlotStatusKey({
        ...flags,
        isBookedForDisplay: false,
        isAvailable: true,
      }),
    ).toBe("available");
    expect(
      resolveSlotStatusKey({
        ...flags,
        isBookedForDisplay: false,
        isPartiallyBooked: true,
      }),
    ).toBe("partiallyBooked");
  });
});

describe("the atom", () => {
  it("resolves an upcoming uncovered session to needs attention, never a free or placeable time", () => {
    const atom = describeAtom(
      at(13),
      at(13) + ATOM,
      context([uncovered(at(13))]),
    );
    expect(atom.statusKey).toBe("needsAttention");
    expect(atom.isBooked).toBe(true);
    expect(atomIsFree(atom)).toBe(false);
    expect(atomIsPlaceable(atom)).toBe(false);
  });

  it("leaves a session that has already ended as booked: nothing is left to act on", () => {
    const atom = describeAtom(
      at(13),
      at(13) + ATOM,
      context([uncovered(at(13))], { nowMs: at(15) }),
    );
    expect(atom.statusKey).toBe("fullyBooked");
  });

  it("leaves a covered session as booked", () => {
    const atom = describeAtom(
      at(10),
      at(10) + ATOM,
      context([
        serverCell(at(10), {
          bookingStatus: "fully-booked",
          overlappingAppointments: [BOOKING],
        }),
      ]),
    );
    expect(atom.statusKey).toBe("fullyBooked");
  });
});

describe("the block and the tooltip", () => {
  it("draws the run as one block titled by its booking", () => {
    const cell = (startMs: number) => ({
      startMs,
      endMs: startMs + ATOM,
      statusKey: "needsAttention" as const,
      stateLabel: SLOT_STATUS_TOKENS.needsAttention.label,
      isRequested: false,
      overlapping: [BOOKING],
    });
    const blocks = buildGridBlocks([[cell(at(13))], [cell(at(13, 30))]], ZONE);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      statusKey: "needsAttention",
      label: "Spanish B1",
      fromRow: 0,
      toRow: 2,
    });
  });

  it("says the session is outside the published hours, ahead of the booking's detail", () => {
    expect(
      busyTooltip({ statusKey: "needsAttention", overlapping: [BOOKING] }),
    ).toEqual({
      title: "Spanish B1",
      lines: [
        "This session is outside the published hours.",
        "CONSULTATION",
        "with Charlotte Reid",
      ],
    });
  });

  it("still explains itself when the booking's detail is missing", () => {
    expect(
      busyTooltip({ statusKey: "needsAttention", overlapping: [] }),
    ).toEqual({
      title: "Needs attention",
      lines: ["This session is outside the published hours."],
    });
  });

  it("leaves a booked cell's tooltip as the booking's detail alone", () => {
    expect(
      busyTooltip({ statusKey: "fullyBooked", overlapping: [BOOKING] }),
    ).toEqual({
      title: "Spanish B1",
      lines: ["CONSULTATION", "with Charlotte Reid"],
    });
    expect(
      busyTooltip({ statusKey: "fullyBooked", overlapping: [] }),
    ).toBeNull();
  });
});

describe("on the host's grid", () => {
  beforeEach(() => {
    toastMock.mockClear();
    toggleSlotMock.mockClear();
    const cells = new Map<number, ServerCell>();
    for (let start = at(9); start < at(12); start += ATOM) {
      cells.set(start, serverCell(start));
    }
    for (const start of [at(13), at(13, 30)])
      cells.set(start, uncovered(start));
    calendarData = {
      consultantDetails: { id: "consultant-1", name: "Ada" },
      serverCells: cells,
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
      availabilityFreshness: {
        freshness: "unknown",
        label: null,
        failed: false,
      },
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
      toggleSlot: toggleSlotMock,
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

  function renderGrid() {
    render(
      <UnifiedCalendar
        consultantId="consultant-1"
        eventType="consultation"
        eventId="consultation-1"
        mode="allocate"
        durationInHours={1}
        viewerZone={ZONE}
        focus={{ at: FOCUS_AT, precision: "session" }}
      />,
    );
    return screen.getByRole("grid");
  }

  it("names the cells, keeps the row drawn and draws one alert block with the warning glyph", () => {
    const grid = renderGrid();
    const cells = grid.querySelectorAll("[data-slot-state='needsAttention']");
    expect(cells).toHaveLength(2);
    for (const cell of Array.from(cells)) {
      expect(cell.getAttribute("aria-label")).toMatch(/^Needs attention · Wed/);
      expect(cell).toHaveAttribute("aria-disabled", "true");
    }
    const blocks = screen
      .getByTestId("grid-blocks")
      .querySelectorAll("[data-block-state='needsAttention']");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].textContent).toContain("Spanish B1");
    expect(blocks[0].className).toContain("bg-slot-alert-fill");
    expect(
      blocks[0].querySelector("[data-slot-icon='warning']"),
    ).not.toBeNull();
  });

  it("cannot be picked: a click places nothing and says the time is booked", () => {
    const grid = renderGrid();
    const cell = grid.querySelector("[data-slot-state='needsAttention']");
    fireEvent.click(cell as Element);
    expect(toggleSlotMock).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "This slot is already booked. Try another time.",
      }),
    );
  });
});
