/**
 * A save the pre-save check refuses because picked times are already booked
 * answers 400 and names those times: they leave the selection, the other picks
 * stay, and the grid is told to refetch.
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
jest.mock("@/lib/scheduling/allocationAlgorithms", () => ({
  AllocationAlgorithms: {
    manualAllocate: jest.fn(() =>
      Promise.resolve({
        success: false,
        selectedSlots: [],
        httpStatus: 400,
        errorCode: "VALIDATION_ERROR",
        error: "One of these times is already booked. Pick another time.",
        // Both half-hours of the first session, as the validator names them.
        takenSlotStarts: [0, 1].map((i) =>
          new Date(
            Date.UTC(2030, 5, 12, 4, 30) + i * 30 * 60 * 1000,
          ).toISOString(),
        ),
      }),
    ),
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

it("drops the booked session, keeps the other pick, names the time and refetches", async () => {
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
      description: expect.stringMatching(/10:00\s?am/i),
    }),
  );
  jest.useRealTimers();
});
