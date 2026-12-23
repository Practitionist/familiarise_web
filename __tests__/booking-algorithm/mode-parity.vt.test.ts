/**
 * Mode parity: the surviving client allocation entry points (manual /
 * requested) must agree on required-slot math — including the in-progress
 * reschedule reduction. Auto mode has no client engine left to compare since
 * #997/#1132 (the server picks under `isAuto`), so the auto cases here — which
 * only ever exercised the deleted client oracle — are gone; the server's picks
 * are covered by schedulingService.test.ts ("Auto allocation", "Auto
 * allocation - timezone day shift") and preference-scored-allocation.test.ts.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
process.env.TZ = "Asia/Kolkata";

import "./setup.vt";

import {
  AllocationAlgorithms,
  type AllocationOptions,
} from "@/lib/scheduling/allocationAlgorithms";
import { AllocationService } from "@/lib/scheduling/allocationService";
import {
  validateEventSlots,
  getEventConstraints,
  getSlotLimits,
} from "@/lib/scheduling/intervalSelectionValidation";
import { type CalendarInterval } from "@/lib/scheduling/calendarUtils";
import { makeConsecutiveTimeSlots } from "../fixtures/booking.mockData.vt";

let mockAllocateSlots: MockInstance;

beforeEach(() => {
  mockAllocateSlots = vi
    .spyOn(AllocationService, "allocateSlots")
    .mockResolvedValue({ success: true, data: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Pin the clock so Aug 2026 fixtures stay "future" vs `new Date()` past-slot
// guards in AllocationAlgorithms — otherwise CI fails once wall-clock catches
// up (as of 2026-08-03 09:00Z the first fixture day is already past).
beforeAll(() => {
  vi.useFakeTimers({ toNotFake: ["nextTick", "setImmediate"] });
  vi.setSystemTime(new Date("2026-07-20T12:00:00.000Z"));
});
afterAll(() => {
  vi.useRealTimers();
});

describe("required-count parity across the surviving modes", () => {
  const base: AllocationOptions = {
    eventType: "subscription",
    eventId: "sub-1",
    sessionsPerWeek: 1,
    sessionDurationInHours: 1,
    startDate: new Date("2026-08-02T00:00:00.000Z"),
    endDate: new Date("2026-08-29T23:59:59.000Z"),
    totalSessions: 4, // 4 sessions × 2 atoms = 8 slots
  };

  it("manual and requested reject the same wrong count with the same expectation", async () => {
    const sixSlots = [
      ...makeConsecutiveTimeSlots("2026-08-03T09:00:00.000Z", 2),
      ...makeConsecutiveTimeSlots("2026-08-10T09:00:00.000Z", 2),
      ...makeConsecutiveTimeSlots("2026-08-17T09:00:00.000Z", 2),
    ] as CalendarInterval[];

    // Fewer sessions than the plan is a partial for the expert to confirm.
    const manual = await AllocationAlgorithms.manualAllocate(sixSlots, base);
    expect(manual.success).toBe(false);
    expect(manual).toMatchObject({
      errorCode: "SLOT_SHORTAGE",
      placeableSessions: 3,
      requiredSessions: 4,
    });

    const requested = await AllocationAlgorithms.allocateRequestedSlots({
      ...base,
      requestedSlots: sixSlots,
    });
    expect(requested.success).toBe(false);
    expect(requested.error).toContain("Requested 6 slots but need 8");
  });

  it("requested honors pastConfirmedSlotCount like manual (in-progress reschedule)", async () => {
    // 1 of 4 sessions already confirmed in the past → only 6 future atoms due.
    const withPast = { ...base, pastConfirmedSlotCount: 2 };
    const sixSlots = [
      ...makeConsecutiveTimeSlots("2026-08-03T09:00:00.000Z", 2),
      ...makeConsecutiveTimeSlots("2026-08-10T09:00:00.000Z", 2),
      ...makeConsecutiveTimeSlots("2026-08-17T09:00:00.000Z", 2),
    ] as CalendarInterval[];

    const manual = await AllocationAlgorithms.manualAllocate(
      sixSlots,
      withPast,
    );
    expect(manual.success).toBe(true);

    const requested = await AllocationAlgorithms.allocateRequestedSlots({
      ...withPast,
      requestedSlots: sixSlots,
    });
    expect(requested.success).toBe(true);
    expect(mockAllocateSlots).toHaveBeenCalledTimes(2);
  });

  it("requested honors totalSessions as authoritative (previously ignored)", async () => {
    // Period spans 4 weeks × 1 call = 4 sessions, but the plan says 2.
    const twoSessionPlan = { ...base, totalSessions: 2 };
    const fourSlots = [
      ...makeConsecutiveTimeSlots("2026-08-03T09:00:00.000Z", 2),
      ...makeConsecutiveTimeSlots("2026-08-10T09:00:00.000Z", 2),
    ] as CalendarInterval[];

    const requested = await AllocationAlgorithms.allocateRequestedSlots({
      ...twoSessionPlan,
      requestedSlots: fourSlots,
    });
    expect(requested.success).toBe(true);
  });
});

describe("getSlotLimits defensive bounds", () => {
  it("maxSlots floors at 0 when past sessions exceed the plan total (over-allocated data)", () => {
    const limits = getSlotLimits("subscription", {
      sessionDurationInHours: 1,
      maxTotalCalls: 4,
      // 6 past sessions × 2 atoms — more than the plan's 4 sessions
      pastConfirmedSlotCount: 12,
      sessionsPerWeek: 1,
      startDate: new Date("2026-08-02T00:00:00.000Z"),
      endDate: new Date("2026-08-29T23:59:59.000Z"),
    });
    expect(limits.maxSlots).toBe(0);
  });

  it("an unscheduled class sizes from the plan total without a period", () => {
    const limits = getSlotLimits("class", {
      sessionDurationInHours: 2,
      sessionsPerWeek: 3,
      maxTotalCalls: 72,
    });
    expect(limits).toEqual({
      minSlots: 288,
      maxSlots: 288,
      slotsPerSession: 4,
      totalSessions: 72,
    });
  });
});

describe("consecutive-atom rules at the scheduling-timezone day boundary", () => {
  it("a consultation may cross IST midnight when its atoms are consecutive (server parity)", () => {
    // 18:00Z–19:00Z = 23:30–00:30 IST: consecutive, on two IST days.
    const straddling = makeConsecutiveTimeSlots(
      "2026-08-03T18:00:00.000Z",
      2,
    ) as CalendarInterval[];
    const options = { durationInHours: 1 };
    const verdict = validateEventSlots(
      straddling,
      "consultation",
      getEventConstraints("consultation", options),
      getSlotLimits("consultation", options),
      options,
    );
    expect(verdict.isValid).toBe(true);

    // A gap across midnight is still refused: contiguity, not the day, decides.
    const gappy = [
      ...makeConsecutiveTimeSlots("2026-08-03T18:00:00.000Z", 1),
      ...makeConsecutiveTimeSlots("2026-08-03T19:00:00.000Z", 1),
    ] as CalendarInterval[];
    const refused = validateEventSlots(
      gappy,
      "consultation",
      getEventConstraints("consultation", options),
      getSlotLimits("consultation", options),
      options,
    );
    expect(refused.isValid).toBe(false);
    expect(refused.errors.join(" ")).toContain("consecutive");
  });

  it("1.5h and 2h sessions require 3 and 4 consecutive atoms", () => {
    for (const [duration, atoms] of [
      [1.5, 3],
      [2, 4],
    ] as const) {
      const options = { durationInHours: duration };
      const consecutive = makeConsecutiveTimeSlots(
        "2026-08-03T09:00:00.000Z",
        atoms,
      ) as CalendarInterval[];
      const gappy = [
        ...makeConsecutiveTimeSlots("2026-08-03T09:00:00.000Z", atoms - 1),
        ...makeConsecutiveTimeSlots("2026-08-03T14:00:00.000Z", 1),
      ] as CalendarInterval[];

      const good = validateEventSlots(
        consecutive,
        "consultation",
        getEventConstraints("consultation", options),
        getSlotLimits("consultation", options),
        options,
      );
      expect(good.isValid).toBe(true);

      const bad = validateEventSlots(
        gappy,
        "consultation",
        getEventConstraints("consultation", options),
        getSlotLimits("consultation", options),
        options,
      );
      expect(bad.isValid).toBe(false);
    }
  });
});
