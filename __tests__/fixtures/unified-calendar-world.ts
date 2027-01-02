/**
 * What `useCalendarData` and `useEventSlotAllocation` answer for a grid at
 * rest: nothing loaded, nothing picked, nothing saving. A test overrides the
 * fields its case reads.
 */

/** `useCalendarData` for an expert with no cells, bookings or quota loaded. */
import { vi } from "vitest";
export function calendarAtRest(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    expertDetails: { id: "expert-1", name: "Ada" },
    serverCells: new Map(),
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
    ...over,
  };
}

/** `useEventSlotAllocation` with no picks and no save in flight. */
export function allocationAtRest(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    selectedSlots: [],
    isAllocating: false,
    isValid: true,
    validationErrors: [],
    requiredSlots: 2,
    toggleSlot: vi.fn(),
    clearSlots: vi.fn(),
    removeSlots: vi.fn(),
    manualAllocate: vi.fn(),
    autoAllocate: vi.fn(),
    partialOffer: null,
    dismissPartialOffer: vi.fn(),
    canAddSlot: () => true,
    ...over,
  };
}
