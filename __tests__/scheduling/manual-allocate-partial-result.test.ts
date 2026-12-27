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
