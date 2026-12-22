/**
 * What `useCalendarData` and `useEventSlotAllocation` answer for a grid at
 * rest: nothing loaded, nothing picked, nothing saving. A test overrides the
 * fields its case reads.
 */

/** `useCalendarData` for an expert with no cells, bookings or quota loaded. */
export function calendarAtRest(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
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
    toggleSlot: jest.fn(),
    clearSlots: jest.fn(),
    removeSlots: jest.fn(),
    manualAllocate: jest.fn(),
    autoAllocate: jest.fn(),
    partialOffer: null,
    dismissPartialOffer: jest.fn(),
    canAddSlot: () => true,
    ...over,
  };
}
