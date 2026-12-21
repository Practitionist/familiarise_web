/**
 * The grid's "Only N of M sessions fit" dialog: a mentorship may place the N
 * that fit now; a class is told how many fit and to open more hours, and is
 * offered no partial save.
 */

jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

jest.mock("../../hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => calendarData,
}));

jest.mock("../../hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: () => null,
  useEventSlotAllocation: () => allocation,
}));

import React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";

import {
  UnifiedCalendar,
  type UnifiedCalendarProps,
} from "@/components/scheduling/UnifiedCalendar";

const ZONE = "America/New_York";
const FOCUS_AT = new Date(Date.UTC(2030, 5, 12, 14, 0));

let calendarData: Record<string, unknown>;
let allocation: Record<string, unknown>;
const manualAllocate = jest.fn();
const autoAllocate = jest.fn();

beforeEach(() => {
  manualAllocate.mockClear();
  autoAllocate.mockClear();
  calendarData = {
    consultantDetails: { id: "consultant-1", name: "Ada" },
    serverCells: new Map(),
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
    requiredSlots: 72,
    toggleSlot: jest.fn(),
    clearSlots: jest.fn(),
    removeSlots: jest.fn(),
    manualAllocate,
    autoAllocate,
    partialOffer: null,
    dismissPartialOffer: jest.fn(),
    slotLimits: { slotsPerSession: 2, maxSlots: 72, totalSessions: 36 },
    canAddSlot: () => true,
  };
});

function renderGrid(
  eventType: UnifiedCalendarProps["eventType"],
  offer: { placeableSessions: number; requiredSessions: number; mode: string },
) {
  allocation.partialOffer = offer;
  render(
    <UnifiedCalendar
      consultantId="consultant-1"
      eventType={eventType}
      eventId="event-1"
      mode="allocate"
      sessionDurationInHours={1}
      sessionsPerWeek={3}
      totalSessions={36}
      viewerZone={ZONE}
      focus={{ at: FOCUS_AT, precision: "session" }}
    />,
  );
  return screen.getByRole("alertdialog");
}

describe("a mentorship", () => {
  it("is offered the sessions that fit, placed with the partial save", () => {
    const dialog = renderGrid("subscription", {
      placeableSessions: 2,
      requiredSessions: 3,
      mode: "auto",
    });
    expect(dialog).toHaveTextContent("Only 2 of 3 sessions fit");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Schedule 2 now" }),
    );
    expect(autoAllocate).toHaveBeenCalledWith(expect.anything(), {
      allowPartial: true,
    });
  });
});

describe.each(["auto", "manual"])("a class, scheduled by %s", (mode) => {
  it("is told how many fit and to open more hours, and is offered no partial save", () => {
    const dialog = renderGrid("class", {
      placeableSessions: 25,
      requiredSessions: 36,
      mode,
    });
    expect(dialog).toHaveTextContent("Only 25 of 36 sessions fit");
    expect(dialog).toHaveTextContent("nothing was saved");
    expect(dialog).toHaveTextContent(/open more hours/i);
    expect(
      within(dialog).queryByRole("button", { name: /Schedule/ }),
    ).toBeNull();

    const hours = within(dialog).getByRole("link", { name: /Availability/ });
    expect(hours).toHaveAttribute(
      "href",
      "/dashboard/consultant/consultant-1/availability",
    );
    expect(hours).toHaveAttribute("target", "_blank");

    for (const button of within(dialog).getAllByRole("button")) {
      fireEvent.click(button);
    }
    expect(autoAllocate).not.toHaveBeenCalled();
    expect(manualAllocate).not.toHaveBeenCalled();
  });
});
