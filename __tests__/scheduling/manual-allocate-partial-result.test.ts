/**
 * A partial placement's counts reach the caller of the client's manual
 * allocate, so the save can say how many sessions are still to be placed.
 */
import { afterEach, expect, it, vi } from "vitest";
import { AllocationAlgorithms } from "@/lib/scheduling/allocationAlgorithms";
import { AllocationService } from "@/lib/scheduling/allocationService";
import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";

const ATOM = 30 * 60 * 1000;
const START = Date.UTC(2030, 5, 12, 4, 30);
const oneHour: CalendarInterval[] = [0, 1].map((i) => ({
  startTime: new Date(START + i * ATOM),
  endTime: new Date(START + (i + 1) * ATOM),
  isAvailable: true,
  isBooked: false,
}));

afterEach(() => vi.restoreAllMocks());

it("passes a partial placement's counts through", async () => {
  vi.spyOn(AllocationService, "allocateSlots").mockResolvedValue({
    success: true,
    partial: true,
    placedSessions: 3,
    requiredSessions: 4,
    unplacedSessions: 1,
  });
  const result = await AllocationAlgorithms.manualAllocate(oneHour, {
    eventType: "consultation",
    eventId: "event-1",
    durationInHours: 1,
  });
  expect(result).toMatchObject({
    success: true,
    partial: true,
    placedSessions: 3,
    requiredSessions: 4,
    unplacedSessions: 1,
  });
});

it("reports no partial placement after a full save", async () => {
  vi.spyOn(AllocationService, "allocateSlots").mockResolvedValue({
    success: true,
  });
  const result = await AllocationAlgorithms.manualAllocate(oneHour, {
    eventType: "consultation",
    eventId: "event-1",
    durationInHours: 1,
  });
  expect(result.success).toBe(true);
  expect(result.partial).toBeUndefined();
});

it("a class may meet twice in a week its plan gives one session; a mentorship may not", async () => {
  const send = vi
    .spyOn(AllocationService, "allocateSlots")
    .mockResolvedValue({ success: true });
  const nextDay = oneHour.map((slot) => ({
    ...slot,
    startTime: new Date(slot.startTime.getTime() + 48 * ATOM),
    endTime: new Date(slot.endTime.getTime() + 48 * ATOM),
  }));
  const save = (eventType: "class" | "mentorship") =>
    AllocationAlgorithms.manualAllocate([...oneHour, ...nextDay], {
      eventType,
      eventId: "event-1",
      sessionDurationInHours: 1,
      sessionsPerWeek: 1,
      totalSessions: 2,
      schedulingTimezone: "UTC",
    });

  expect(await save("class")).toMatchObject({ success: true });
  expect(send).toHaveBeenCalledTimes(1);
  expect(await save("mentorship")).toMatchObject({ success: false });
  expect(send).toHaveBeenCalledTimes(1);
});
