/**
 * What a learner sees: Open, Picked, Just taken, and one "Not available" look
 * for every reason a time cannot be picked. The collapse is paint only: each
 * cell keeps its own state, name, tooltip and click behaviour.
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
import { buildGridBlocks } from "@/lib/scheduling/grid-blocks";
import {
  BUYER_LEGEND_KEYS,
  NOT_AVAILABLE_LABEL,
  SLOT_STATUS_KEYS,
  SLOT_STATUS_TOKENS,
  paintKeyFor,
  resolveSlotStatusKey,
  slotAudienceFor,
  type SlotStatusKey,
  type SlotVisualFlags,
} from "@/lib/scheduling/interval-status-tokens";
import type { ServerCell } from "@/lib/scheduling/week-grid-model";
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

const KEPT: SlotStatusKey[] = [
  "available",
  "selected",
  "justTaken",
  "thisEvent",
  "past",
  "unavailable",
  "notAvailable",
];
const COLLAPSED = SLOT_STATUS_KEYS.filter((key) => !KEPT.includes(key));

describe("the paint collapse", () => {
  it("collapses every reason a time cannot be picked, and nothing else", () => {
    expect([...COLLAPSED].sort()).toEqual(
      [
        "fullyBooked",
        "onHold",
        "needsAttention",
        "partiallyBooked",
        "rescheduling",
        "tooSoon",
        "beyondHorizon",
        "limitReached",
        "outsidePeriod",
        "outsideCoHostHours",
      ].sort(),
    );
    for (const key of COLLAPSED) {
      expect(paintKeyFor(key, "learner")).toBe("notAvailable");
    }
    for (const key of KEPT) {
      expect(paintKeyFor(key, "learner")).toBe(key);
    }
  });

  it("leaves a host's grid exactly as resolved", () => {
    for (const key of SLOT_STATUS_KEYS) {
      expect(paintKeyFor(key, "host")).toBe(key);
    }
  });

  it("never hides a state a click can pick", () => {
    for (const key of COLLAPSED) {
      expect(SLOT_STATUS_TOKENS[key].interactive).toBe(false);
    }
    expect(SLOT_STATUS_TOKENS.notAvailable.interactive).toBe(false);
  });

  it("paints the one look in the not-available family with its own glyph", () => {
    expect(SLOT_STATUS_TOKENS.notAvailable).toMatchObject({
      label: NOT_AVAILABLE_LABEL,
      family: "notAvailable",
      icon: "minus",
      fill: "bg-slot-not-available-fill",
      border: "border-slot-not-available-border",
    });
    expect(SLOT_STATUS_TOKENS.notAvailable.pattern).toBeUndefined();
  });

  it("is a look, never a state: no combination of facts resolves to it", () => {
    const bit = (bits: number, index: number) => Boolean(bits & (1 << index));
    // `Required`, so a flag added to the resolver has to be added here too.
    const flagsOf = (bits: number): Required<SlotVisualFlags> => ({
      isSelected: bit(bits, 0),
      isJustTaken: bit(bits, 1),
      isThisEventSlot: bit(bits, 2),
      isRescheduling: bit(bits, 3),
      isBookedForDisplay: bit(bits, 4),
      isNeedsAttention: bit(bits, 5),
      isOnHold: bit(bits, 6),
      isPartiallyBooked: bit(bits, 7),
      isAvailable: bit(bits, 8),
      isOutsidePeriod: bit(bits, 9),
      isTooSoon: bit(bits, 10),
      isBeyondHorizon: bit(bits, 11),
      isLimitReached: bit(bits, 12),
      isOutsideCoHostHours: bit(bits, 13),
      isInPast: bit(bits, 14),
    });
    const seen = new Set<SlotStatusKey>();
    for (let bits = 0; bits < 1 << Object.keys(flagsOf(0)).length; bits += 1) {
      seen.add(resolveSlotStatusKey(flagsOf(bits)));
    }
    expect(seen.has("notAvailable")).toBe(false);
    expect([...seen].sort()).toEqual(
      SLOT_STATUS_KEYS.filter((key) => key !== "notAvailable").sort(),
    );
  });

  it("explains four looks to a learner", () => {
    expect(BUYER_LEGEND_KEYS).toEqual([
      "available",
      "selected",
      "justTaken",
      "notAvailable",
    ]);
  });

  it("reads the audience the way the legend always has", () => {
    expect(slotAudienceFor(undefined, "allocate")).toBe("host");
    expect(slotAudienceFor(undefined, "select")).toBe("learner");
    expect(slotAudienceFor(undefined, "view")).toBe("learner");
    expect(slotAudienceFor(true, "select")).toBe("host");
    expect(slotAudienceFor(false, "allocate")).toBe("learner");
  });
});

describe("blocks under the collapse", () => {
  const cell = (startMs: number, statusKey: SlotStatusKey) => ({
    startMs,
    endMs: startMs + ATOM,
    statusKey,
    stateLabel: SLOT_STATUS_TOKENS[statusKey].label,
    isRequested: false,
    overlapping: [],
  });
  const matrix = [
    [cell(at(10), "fullyBooked")],
    [cell(at(10, 30), "fullyBooked")],
    [cell(at(11), "selected")],
  ];

  it("draws a learner no block for booked time, and still one for a pick", () => {
    const blocks = buildGridBlocks(matrix, ZONE, (key) =>
      paintKeyFor(key, "learner"),
    );
    expect(blocks.map((block) => block.statusKey)).toEqual(["selected"]);
  });

  it("draws a host both", () => {
    expect(
      buildGridBlocks(matrix, ZONE).map((block) => block.statusKey),
    ).toEqual(["fullyBooked", "selected"]);
  });
});

describe("on the grid", () => {
  const onPainted = jest.fn();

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

  beforeEach(() => {
    toastMock.mockClear();
    toggleSlotMock.mockClear();
    onPainted.mockClear();
    // 09:00–10:00 open, 10:00–11:00 booked, 11:00–11:30 too soon, 11:30 limit reached.
    const cells = new Map<number, ServerCell>();
    for (const start of [at(9), at(9, 30)]) cells.set(start, serverCell(start));
    for (const start of [at(10), at(10, 30)]) {
      cells.set(start, serverCell(start, { bookingStatus: "fully-booked" }));
    }
    cells.set(at(11), serverCell(at(11), { tooSoon: true }));
    cells.set(at(11, 30), serverCell(at(11, 30), { limitReached: true }));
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
      leadMs: null,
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

  function renderGrid(surface: "learner" | "host") {
    render(
      <UnifiedCalendar
        consultantId="consultant-1"
        eventType="consultation"
        eventId="consultation-1"
        mode={surface === "host" ? "allocate" : "select"}
        durationInHours={1}
        viewerZone={ZONE}
        focus={{ at: FOCUS_AT, precision: "session" }}
        onPaintedKeysChange={onPainted}
      />,
    );
    return screen.getByRole("grid");
  }

  const cellAt = (grid: HTMLElement, startMs: number) => {
    const found = grid.querySelector(
      `[data-slot-start="${new Date(startMs).toISOString()}"]`,
    );
    if (!(found instanceof HTMLElement)) throw new Error("cell not rendered");
    return found;
  };

  it("paints a learner one not-available run across booked, too soon and limit reached", () => {
    const grid = renderGrid("learner");
    const run = [at(10), at(10, 30), at(11), at(11, 30)].map((start) =>
      cellAt(grid, start),
    );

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
    const grid = renderGrid("learner");

    expect(
      [at(10), at(11), at(11, 30)].map((start) =>
        cellAt(grid, start).getAttribute("data-slot-state"),
      ),
    ).toEqual(["fullyBooked", "tooSoon", "limitReached"]);
    expect(cellAt(grid, at(10)).getAttribute("aria-label")).toMatch(
      /^Booked · Wed/,
    );
    expect(cellAt(grid, at(11)).getAttribute("aria-label")).toMatch(
      /^Too soon · Wed/,
    );
    expect(cellAt(grid, at(11)).getAttribute("title")).toContain(
      SLOT_STATUS_TOKENS.tooSoon.hint,
    );
    expect(cellAt(grid, at(11, 30)).getAttribute("title")).toContain(
      SLOT_STATUS_TOKENS.limitReached.hint,
    );
  });

  it("leaves open time open and pickable for the learner", () => {
    const grid = renderGrid("learner");
    const open = cellAt(grid, at(9));

    expect(open).toHaveAttribute("data-slot-paint", "available");
    expect(open.className).toContain("bg-slot-open-fill");
    expect(open).not.toHaveAttribute("aria-disabled");
    fireEvent.click(open);
    expect(toggleSlotMock).toHaveBeenCalledTimes(1);
  });

  it("answers a learner's click on a collapsed cell with that cell's own reason", () => {
    const grid = renderGrid("learner");

    fireEvent.click(cellAt(grid, at(11)));
    expect(toastMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Too soon" }),
    );
    fireEvent.click(cellAt(grid, at(11, 30)));
    expect(toastMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Limit reached" }),
    );
    expect(toggleSlotMock).not.toHaveBeenCalled();
  });

  it("reports the looks painted, so the learner's legend lists Not available once", () => {
    renderGrid("learner");
    const [keys, counts] =
      onPainted.mock.calls[onPainted.mock.calls.length - 1];

    expect(keys.has("notAvailable")).toBe(true);
    for (const key of ["fullyBooked", "tooSoon", "limitReached"]) {
      expect(keys.has(key)).toBe(false);
    }
    expect(counts.get("notAvailable")).toBe(4);
    expect(counts.get("available")).toBe(2);
  });

  it("paints a host every state apart, as resolved", () => {
    const grid = renderGrid("host");

    expect(
      [at(10), at(11), at(11, 30)].map((start) =>
        cellAt(grid, start).getAttribute("data-slot-paint"),
      ),
    ).toEqual(["fullyBooked", "tooSoon", "limitReached"]);
    expect(
      cellAt(grid, at(11)).querySelector("[data-slot-icon='clock']"),
    ).not.toBeNull();
    expect(
      cellAt(grid, at(11, 30)).querySelector("[data-slot-icon='ban']"),
    ).not.toBeNull();
    expect(
      screen
        .getByTestId("grid-blocks")
        .querySelectorAll("[data-block-state='fullyBooked']"),
    ).toHaveLength(1);
    const [keys] = onPainted.mock.calls[onPainted.mock.calls.length - 1];
    expect(keys.has("fullyBooked")).toBe(true);
    expect(keys.has("notAvailable")).toBe(false);
  });
});
