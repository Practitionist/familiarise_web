/**
 * A refusal that names times, a 409 TIMES_TAKEN from a lost lock or a 400 from
 * the pre-save check that finds a pick already booked: only those sessions
 * leave the selection, the message lists them in the grid's zone, and the grid
 * is told to refetch.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { useEffect } from "react";
import { act, render } from "@testing-library/react";

import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";

const ATOM = 30 * 60 * 1000;
const FIRST = Date.UTC(2030, 5, 12, 4, 30);
const SECOND = Date.UTC(2030, 5, 13, 4, 30);

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
const mockManualAllocate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/scheduling/allocationAlgorithms", () => ({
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
const onStaleData = vi.fn();

function Probe() {
  const value = useEventSlotAllocation({
    eventType: "mentorship",
    eventId: "subscription-1",
    expertId: "expert-1",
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
    name: "400 SLOT_TAKEN, naming the expert's own booking",
    title: "That time is taken — pick another",
    answer: {
      httpStatus: 400,
      errorCode: "SLOT_TAKEN",
      error:
        "Wed 12 Jun, 10:00 – 11:00 AM is taken by your class “Interview”. Pick another time.",
      takenSlotStarts: [new Date(FIRST).toISOString()],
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
    vi.clearAllMocks();
    mockManualAllocate.mockResolvedValue({
      success: false,
      selectedSlots: [],
      httpStatus: 400,
      errorCode: "VALIDATION_ERROR",
      takenSlotStarts: [new Date(FIRST + ATOM).toISOString()],
    });
  });

  it("drops that whole session, never half of it", async () => {
    vi.useFakeTimers();
    const view = render(<Probe />);
    act(() => api?.setSelectedSlots([...atoms(FIRST), ...atoms(SECOND)]));

    await act(async () => {
      await api?.manualAllocate();
    });
    await act(async () => {
      vi.runOnlyPendingTimers();
    });

    expect(mockManualAllocate).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("span")).toHaveAttribute(
      "data-starts",
      `${SECOND},${SECOND + ATOM}`,
    );
    vi.useRealTimers();
  });
});

describe.each(refusals)("$name", ({ answer, title }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockManualAllocate.mockResolvedValue({
      success: false,
      selectedSlots: [],
      ...answer,
    });
  });

  it("drops only the named session, keeps the other picks, names the time and refetches", async () => {
    vi.useFakeTimers();
    const view = render(<Probe />);
    act(() => api?.setSelectedSlots([...atoms(FIRST), ...atoms(SECOND)]));

    await act(async () => {
      await api?.manualAllocate();
    });
    await act(async () => {
      vi.runOnlyPendingTimers();
    });

    expect(view.container.querySelector("span")).toHaveAttribute(
      "data-starts",
      `${SECOND},${SECOND + ATOM}`,
    );
    expect(onStaleData).toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title,
        description: expect.stringMatching(/10:00(\s?am| – 11:00 AM)/i),
      }),
    );
    vi.useRealTimers();
  });
});

describe("a schedule the search offered, saved as shown", () => {
  const starts = (view: ReturnType<typeof render>) =>
    view.container.querySelector("span")?.getAttribute("data-starts");
  const saveOffered = async () => {
    vi.useFakeTimers();
    const view = render(<Probe />);
    await act(async () => {
      await api?.manualAllocate({
        allowPartial: true,
        slots: [...atoms(FIRST), ...atoms(SECOND)],
      });
      vi.runOnlyPendingTimers();
    });
    return view;
  };

  it("stays picked when the save fails, so it can be sent again", async () => {
    mockManualAllocate.mockRejectedValue(new Error("Failed to fetch"));
    expect(starts(await saveOffered())).toBe(
      [FIRST, FIRST + ATOM, SECOND, SECOND + ATOM].join(","),
    );
  });

  it("loses only the session someone took", async () => {
    mockManualAllocate.mockResolvedValue({
      success: false,
      selectedSlots: [],
      httpStatus: 409,
      errorCode: "TIMES_TAKEN",
      takenSlotStarts: [new Date(FIRST).toISOString()],
    });
    expect(starts(await saveOffered())).toBe([SECOND, SECOND + ATOM].join(","));
  });

  it("leaves nothing picked once it is saved", async () => {
    mockManualAllocate.mockResolvedValue({ success: true, selectedSlots: [] });
    expect(starts(await saveOffered())).toBe("");
  });
});
