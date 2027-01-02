/**
 * What a hand-placed save says and sends: a partial save names the sessions
 * still to be placed, and the override goes out only when the host asks for it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { useEffect } from "react";
import { act, render } from "@testing-library/react";

import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";

const mockToast = vi.hoisted(() => vi.fn());
const mockManualAllocate = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/lib/scheduling/allocationAlgorithms", () => ({
  AllocationAlgorithms: {
    manualAllocate: (...args: unknown[]) => mockManualAllocate(...args),
  },
}));

import {
  useEventSlotAllocation,
  type UseEventSlotAllocationReturn,
} from "@/hooks/scheduling/useScheduling";

const ATOM = 30 * 60 * 1000;
const START = Date.UTC(2030, 5, 12, 4, 30);
const picks: CalendarInterval[] = [0, 1].map((i) => ({
  startTime: new Date(START + i * ATOM),
  endTime: new Date(START + (i + 1) * ATOM),
  isAvailable: true,
  isBooked: false,
}));

let api: UseEventSlotAllocationReturn | null = null;

function Probe({
  allowOverride,
  mentorship,
}: Readonly<{ allowOverride?: boolean; mentorship?: boolean }>) {
  const value = useEventSlotAllocation({
    eventType: mentorship ? "mentorship" : "consultation",
    eventId: "event-1",
    expertId: "expert-1",
    ...(mentorship
      ? {
          sessionDurationInHours: 1,
          sessionsPerWeek: 2,
          planTotalSessions: 12,
          startDate: new Date(Date.UTC(2030, 5, 9)),
          endDate: new Date(Date.UTC(2030, 5, 23)),
        }
      : { durationInHours: 1 }),
    allowOverride,
  });
  useEffect(() => {
    api = value;
  });
  return null;
}

/** Saves the two picks by hand and returns what the allocator was asked. */
async function save(
  result: Record<string, unknown>,
  props: { allowOverride?: boolean; mentorship?: boolean } = {},
  allocateOptions?: { allowPartial?: boolean },
): Promise<Record<string, unknown>> {
  mockManualAllocate.mockResolvedValue({
    success: true,
    selectedSlots: [],
    ...result,
  });
  render(<Probe {...props} />);
  act(() => api?.setSelectedSlots(picks));
  await act(async () => {
    await api?.manualAllocate(allocateOptions);
  });
  return mockManualAllocate.mock.calls[0][1] as Record<string, unknown>;
}

beforeEach(() => {
  mockToast.mockClear();
  mockManualAllocate.mockReset();
});

describe("the toast after a hand-placed save", () => {
  it("says the picked times are confirmed after a full save", async () => {
    await save({});
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Sessions scheduled",
        description: "The times you picked are confirmed.",
      }),
    );
  });

  it("names the sessions still to be placed after a partial save", async () => {
    await save(
      {
        partial: true,
        placedSessions: 5,
        requiredSessions: 6,
        unplacedSessions: 1,
      },
      { mentorship: true },
      { allowPartial: true },
    );
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith({
      variant: "default",
      title: "Some sessions scheduled",
      description:
        "5 of 12 sessions now have times. The remaining 7 sessions still need times.",
    });
  });
});

it("says that the learner's organisation is out of room, in the server's words", async () => {
  const error =
    "Nothing was saved. The learner's organisation has used up its limit for now. You can set these times once the limit is renewed or raised. The current period ends on 1 January 2027.";
  await save({
    success: false,
    httpStatus: 402,
    errorCode: "PROGRAM_CAP_EXHAUSTED",
    error,
  });
  expect(mockToast).toHaveBeenCalledTimes(1);
  expect(mockToast).toHaveBeenCalledWith({
    variant: "destructive",
    title: "The organisation's limit is reached",
    description: error,
  });
});

describe("the override in a hand-placed save", () => {
  it("is not sent unless the host asked for it", async () => {
    expect((await save({})).override).toBeUndefined();
  });

  it("is sent when the host asked for it", async () => {
    expect((await save({}, { allowOverride: true })).override).toBe(true);
  });
});

it("says nothing over the page when a whole session is picked; the tray counts it", async () => {
  render(<Probe mentorship />);
  // Toasts are queued on a timer, so the check waits for one.
  await act(async () => {
    api?.toggleSlot(picks[0], picks);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(api?.selectedSlots).toHaveLength(2);
  expect(mockToast).not.toHaveBeenCalled();
});

it("saves the times the server offered, whatever is picked on the grid", async () => {
  const offered = picks.map((slot) => ({
    ...slot,
    startTime: new Date(slot.startTime.getTime() + 48 * ATOM),
    endTime: new Date(slot.endTime.getTime() + 48 * ATOM),
  }));
  mockManualAllocate.mockResolvedValue({ success: true, selectedSlots: [] });
  render(<Probe mentorship />);
  // One loose half-hour is no session, so the picks alone could not be saved.
  act(() => api?.setSelectedSlots(picks.slice(0, 1)));
  await act(async () => {
    await api?.manualAllocate({ allowPartial: true, slots: offered });
  });
  expect(mockManualAllocate.mock.calls[0][0]).toEqual(offered);
});
