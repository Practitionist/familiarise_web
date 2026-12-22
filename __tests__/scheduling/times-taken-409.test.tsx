/**
 * A refusal that names times, a 409 TIMES_TAKEN from a lost lock or a 400 from
 * the pre-save check that finds a pick already booked: only those sessions
 * leave the selection, the message lists them in the grid's zone, and the grid
 * is told to refetch.
 */
import React, { useEffect } from "react";
import { act, render } from "@testing-library/react";

import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";

const ATOM = 30 * 60 * 1000;
const FIRST = Date.UTC(2030, 5, 12, 4, 30);
const SECOND = Date.UTC(2030, 5, 13, 4, 30);

const mockToast = jest.fn();
jest.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
const mockManualAllocate = jest.fn();
jest.mock("@/lib/scheduling/allocationAlgorithms", () => ({
  AllocationAlgorithms: {
    manualAllocate: (...args: unknown[]) => mockManualAllocate(...args),
  },
}));

import {
  useEventSlotAllocation,
  type UseEventSlotAllocationReturn,
} from "@/hooks/scheduling/useScheduling";

const atoms = (startMs: number): CalendarInterval[] =>
  [0, 1].map((i) => ({
    startTime: new Date(startMs + i * ATOM),
    endTime: new Date(startMs + (i + 1) * ATOM),
    isAvailable: true,
    isBooked: false,
  }));

let api: UseEventSlotAllocationReturn | null = null;
const onStaleData = jest.fn();

function Probe() {
  const value = useEventSlotAllocation({
    eventType: "subscription",
    eventId: "subscription-1",
    consultantId: "consultant-1",
    sessionDurationInHours: 1,
    sessionsPerWeek: 2,
    startDate: new Date(Date.UTC(2030, 5, 10)),
    endDate: new Date(Date.UTC(2030, 5, 17)),
    maxTotalCalls: 2,
    displayZone: "Asia/Kolkata",
    onStaleData,
  });
  useEffect(() => {
    api = value;
  });
  return (
    <span
      data-starts={value.selectedSlots
        .map((s) => s.startTime.getTime())
        .join(",")}
    />
  );
}

const refusals = [
  {
    name: "409 TIMES_TAKEN, naming the session's first half-hour",
    title: "This time was just taken",
    answer: {
      httpStatus: 409,
      errorCode: "TIMES_TAKEN",
      takenSlotStarts: [new Date(FIRST).toISOString()],
    },
  },
  {
    name: "400 VALIDATION_ERROR, naming both booked half-hours",
    title: "These times were just taken",
    answer: {
      httpStatus: 400,
      errorCode: "VALIDATION_ERROR",
      error: "One of these times is already booked. Pick another time.",
      takenSlotStarts: [FIRST, FIRST + ATOM].map((ms) =>
        new Date(ms).toISOString(),
      ),
    },
  },
  {
    name: "409 COHOST_OUTSIDE_HOURS, in the server's own words",
    title: "Outside a co-host's hours",
    answer: {
      httpStatus: 409,
      errorCode: "COHOST_OUTSIDE_HOURS",
      error:
        "Arjun Mehta's published hours don't cover Wed 12 Jun, 10:00 AM. Pick another time.",
      takenSlotStarts: [new Date(FIRST).toISOString()],
    },
  },
];

describe("a refusal naming only the second half-hour of a picked session", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockManualAllocate.mockResolvedValue({
      success: false,
      selectedSlots: [],
      httpStatus: 400,
      errorCode: "VALIDATION_ERROR",
      takenSlotStarts: [new Date(FIRST + ATOM).toISOString()],
    });
  });

  it("drops that whole session, never half of it", async () => {
    jest.useFakeTimers();
    const view = render(<Probe />);
    act(() => api?.setSelectedSlots([...atoms(FIRST), ...atoms(SECOND)]));

    await act(async () => {
      await api?.manualAllocate();
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    expect(mockManualAllocate).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("span")).toHaveAttribute(
      "data-starts",
      `${SECOND},${SECOND + ATOM}`,
    );
    jest.useRealTimers();
  });
});

describe.each(refusals)("$name", ({ answer, title }) => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockManualAllocate.mockResolvedValue({
      success: false,
      selectedSlots: [],
      ...answer,
    });
  });

  it("drops only the named session, keeps the other picks, names the time and refetches", async () => {
    jest.useFakeTimers();
    const view = render(<Probe />);
    act(() => api?.setSelectedSlots([...atoms(FIRST), ...atoms(SECOND)]));

    await act(async () => {
      await api?.manualAllocate();
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    expect(view.container.querySelector("span")).toHaveAttribute(
      "data-starts",
      `${SECOND},${SECOND + ATOM}`,
    );
    expect(onStaleData).toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title,
        description: expect.stringMatching(/10:00\s?am/i),
      }),
    );
    jest.useRealTimers();
  });
});
