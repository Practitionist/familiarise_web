/**
 * Auto-schedule's retry key on the grid: a lost answer is retried with the same
 * key, so a save that worked is replayed; a known answer spends the key, so the
 * next plan week is a new save.
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { useEventSlotAllocation } from "@/hooks/scheduling/useScheduling";
import { AllocationService } from "@/lib/scheduling/allocationService";

const START = new Date("2031-03-03T04:30:00.000Z");
const allocateSlots = vi.spyOn(AllocationService, "allocateSlots");
const keys = () =>
  allocateSlots.mock.calls.map(([, , , options]) => options?.idempotencyKey);

const mounted = () =>
  renderHook(() =>
    useEventSlotAllocation({
      eventType: "mentorship",
      eventId: "0193a8b2-5c4e-7abc-8def-00000000c0de",
      expertId: "cp-1",
      sessionsPerWeek: 2,
      sessionDurationInHours: 1,
      startDate: START,
      endDate: new Date(START.getTime() + 7 * 86_400_000),
    }),
  );

beforeEach(() => allocateSlots.mockReset());

it.each([
  ["no answer came back", {}],
  ["the server broke after the save", { httpStatus: 504 }],
])("sends the same key again when %s", async (_what, answer) => {
  allocateSlots.mockResolvedValue({ success: false, error: "?", ...answer });
  const { result } = mounted();
  await act(() => result.current.autoAllocate([]));
  await act(() => result.current.autoAllocate([]));
  expect(keys()[0]).toBeTruthy();
  expect(keys()[1]).toBe(keys()[0]);
});

it.each([
  ["a save", { success: true, data: [] }],
  ["a refusal", { success: false, error: "No room.", httpStatus: 400 }],
])("sends a new key after %s", async (_what, answer) => {
  allocateSlots.mockResolvedValue(answer);
  const { result } = mounted();
  await act(() => result.current.autoAllocate([]));
  await act(() => result.current.autoAllocate([]));
  expect(keys()[1]).not.toBe(keys()[0]);
});
