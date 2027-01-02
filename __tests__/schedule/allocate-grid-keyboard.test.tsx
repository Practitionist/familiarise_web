/**
 * The allocate grid end to end: legend ARIA, valid grid roles, the zone
 * switch, plain-words live status, and activation reaching the selection.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("../../hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => calendarData,
}));

vi.mock("../../hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: () => null,
  useEventSlotAllocation: () => allocation,
}));

import React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { SlotStatusLegend } from "@/components/scheduling/SlotStatusLegend";
import { UnifiedCalendar } from "@/components/scheduling/UnifiedCalendar";
import type { ServerCell } from "@/lib/scheduling/week-grid-model";
import { dayStartInstant } from "@/lib/time/grid-zone";

const ATOM = 30 * 60 * 1000;
const ZONE = "America/New_York";
/** A June week far ahead: no clock change, nothing in the past. */
const FOCUS_AT = new Date(Date.UTC(2030, 5, 12, 14, 0));

function weekCells(): Map<number, ServerCell> {
  const map = new Map<number, ServerCell>();
  const start = dayStartInstant(new Date(2030, 5, 9, 12), ZONE).getTime();
  for (let at = start; at < start + 7 * 24 * 60 * 60 * 1000; at += ATOM) {
    map.set(at, {
      startMs: at,
      endMs: at + ATOM,
      bookingStatus: "available",
      tooSoon: false,
      limitReached: false,
      overlappingAppointments: [],
    });
  }
  return map;
}

let calendarData: Record<string, unknown>;
let allocation: Record<string, unknown>;
const toggleSlotMock = vi.fn();

beforeEach(() => {
  toggleSlotMock.mockReset();
  calendarData = {
    expertDetails: { id: "expert-1", name: "Ada" },
    serverCells: weekCells(),
    cellsWindow: null,
    availableSlots: [],
    eventSlots: [],
    eventTentativeSlots: [],
    weeklyConfirmedCallCounts: {},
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
    allocationError: null,
    isValid: true,
    validationErrors: [],
    requiredSlots: 2,
    toggleSlot: toggleSlotMock,
    canAddSlot: () => true,
    clearSlots: vi.fn(),
    removeSlots: vi.fn(),
    manualAllocate: vi.fn(),
    autoAllocate: vi.fn(),
    partialOffer: null,
    dismissPartialOffer: vi.fn(),
    slotLimits: { slotsPerSession: 2, maxSlots: 10, totalSessions: 5 },
  };
});

describe("SlotStatusLegend ARIA", () => {
  it("labels each key in plain words and hides the swatch", () => {
    render(
      <SlotStatusLegend
        keys={["available", "selected", "rescheduling", "fullyBooked"]}
      />,
    );
    // Each key stays a list item; its words ride a screen-reader-only span.
    expect(screen.queryAllByRole("img")).toEqual([]);
    const items = screen.getAllByRole("listitem");
    expect(
      items.map((item) => item.querySelector(".sr-only")?.textContent),
    ).toEqual([
      "Open: Open to book.",
      "Picked: You have picked this time.",
      "Being moved: Released by a reschedule and waiting for a new time.",
      "Booked: Already taken.",
    ]);
    for (const item of items) {
      expect(item.querySelector("[data-legend-swatch]")).toHaveAttribute(
        "aria-hidden",
        "true",
      );
    }
    expect(screen.queryByText("Not available")).toBeNull();
  });

  it("puts the not-available reasons together under one heading, after the other states", () => {
    render(
      <SlotStatusLegend
        keys={["available", "tooSoon", "limitReached", "past"]}
        counts={new Map([["tooSoon", 3]])}
      />,
    );
    const legend = screen.getByRole("list", {
      name: "What the colours and patterns mean",
    });
    const group = within(legend).getByRole("list", { name: "Not available" });
    expect(
      within(group)
        .getAllByRole("listitem")
        .map((item) => item.querySelector(".sr-only")?.textContent),
    ).toEqual([
      "Too soon: Too close to its start for this booking — pick a later time., 3 half-hours this week",
      "Limit reached: This plan's sessions for that week or day are already used.",
    ]);
    const swatches = Array.from(
      legend.querySelectorAll("[data-legend-swatch]"),
    ).map((swatch) => swatch.getAttribute("data-legend-swatch"));
    expect(swatches).toEqual(["available", "past", "tooSoon", "limitReached"]);
    // The reasons share one look; the glyph tells them apart.
    expect(
      group.querySelector("[data-legend-swatch='tooSoon'] [data-slot-icon]"),
    ).toHaveAttribute("data-slot-icon", "clock");
    expect(
      group.querySelector(
        "[data-legend-swatch='limitReached'] [data-slot-icon]",
      ),
    ).toHaveAttribute("data-slot-icon", "ban");
  });
});

describe("UnifiedCalendar allocate grid", () => {
  function renderGrid() {
    return render(
      <UnifiedCalendar
        expertId="expert-1"
        eventType="consultation"
        eventId="consultation-1"
        mode="allocate"
        durationInHours={1}
        viewerZone={ZONE}
        focus={{ at: FOCUS_AT, precision: "session" }}
      />,
    );
  }

  it("renders a valid grid with a header row and one row per half-hour", () => {
    renderGrid();
    const grid = screen.getByRole("grid", {
      name: "Available half-hour times",
    });
    const rows = within(grid).getAllByRole("row");
    expect(rows).toHaveLength(49);
    expect(within(grid).getAllByRole("gridcell")).toHaveLength(48 * 7);
    expect(within(rows[0]).getAllByRole("columnheader")).toHaveLength(8);
    expect(within(grid).getAllByRole("rowheader")).toHaveLength(48);
  });

  it("announces progress in times, never slots", () => {
    renderGrid();
    const status = screen
      .getAllByRole("status")
      .find((element) => element.getAttribute("aria-live") === "polite");
    expect(status?.textContent).toBe("0 of 1 time picked");
    expect(document.body.textContent ?? "").not.toMatch(/\bslots?\b/i);
  });

  it("shows the zone and lets the viewer switch to the device zone", () => {
    // No test machine runs in Chatham, so the device zone always differs.
    render(
      <UnifiedCalendar
        expertId="expert-1"
        eventType="consultation"
        mode="allocate"
        durationInHours={1}
        viewerZone="Pacific/Chatham"
      />,
    );
    const zoneLine = screen.getByTestId("zone-switch");
    expect(zoneLine.textContent).toMatch(/Times shown in/);
    const toggle = within(zoneLine).getByRole("button");
    expect(toggle).toHaveTextContent("Use my device's time zone");
    fireEvent.click(toggle);
    expect(
      within(screen.getByTestId("zone-switch")).getByRole("button"),
    ).toHaveTextContent("Use my profile time zone");
  });

  it("activating a free cell asks the selection for a whole session", () => {
    renderGrid();
    const grid = screen.getByRole("grid");
    const nineAm = within(grid)
      .getAllByRole("button")
      .find(
        (button) =>
          button.getAttribute("data-slot-start") === "2030-06-12T13:00:00.000Z",
      );
    expect(nineAm).toBeDefined();
    fireEvent.click(nineAm as HTMLElement);
    expect(toggleSlotMock).toHaveBeenCalledTimes(1);
    const [, group] = toggleSlotMock.mock.calls[0];
    expect(group).toHaveLength(2);
  });
});
