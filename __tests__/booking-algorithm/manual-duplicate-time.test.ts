/**
 * @vitest-environment node
 */

// Invariant: manual allocation refuses the same half-hour sent twice with a
// typed 400 that says so, before it takes the slot batch or writes anything.

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { appointment: { findMany: vi.fn(async () => []) } },
}));
vi.mock("../../lib/booking/allocation/idempotency", () => ({
  findIdempotentAllocation: vi.fn(async () => null),
}));
vi.mock("../../lib/booking/allocation/identity", () => ({
  getExpertProfileId: vi.fn(async () => "cp-1"),
  getLearnerUserId: vi.fn(async () => null),
}));
vi.mock("../../lib/booking/allocation/guards", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/booking/allocation/guards")
  >("../../lib/booking/allocation/guards")),
  probeConfirmedOverlap: vi.fn(async () => undefined),
  mustBeUnscheduled: vi.fn(() => false),
}));
vi.mock("../../lib/booking/allocation/event-data", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/booking/allocation/event-data")
  >("../../lib/booking/allocation/event-data")),
  fetchEventData: vi.fn(async function () {
    return {
      expert: { id: "cp-1" },
      config: { sessionDurationInHours: 0.5 },
      learnerUserId: null,
      organizationId: null,
      planId: "plan-1",
      settled: false,
      checkoutInProgress: false,
    };
  }),
}));
vi.mock("../../utils/appointmentlock", async () => ({
  ALLOCATOR_LOCK_RETRY_CONFIG: undefined,
  ...(
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).lockDoubles(),
  lockAutoAllocate: vi.fn(async function () {
    return { key: "auto", token: "t" };
  }),
  unlockAutoAllocate: vi.fn(async () => undefined),
}));
vi.mock("../../lib/booking/allocation/slot-batch", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/booking/allocation/slot-batch")
  >("../../lib/booking/allocation/slot-batch")),
  lockPickedSlots: vi.fn(),
}));

import { manualAllocate } from "@/lib/booking/allocation/modes/manual";
import { lockPickedSlots } from "@/lib/booking/allocation/slot-batch";
import { AllocationValidationError } from "@/utils/scheduling-engine/errors";

it("refuses a time sent twice as a typed validation error, not a conflict", async () => {
  // Two class rows that a clock change lands on 07:30Z, sent by a client that skipped the check.
  const slot = "2027-03-14T07:30:00.000Z";
  const refusal = manualAllocate("class", "class-1", [slot, slot]);
  await expect(refusal).rejects.toBeInstanceOf(AllocationValidationError);
  await expect(refusal).rejects.toMatchObject({
    httpStatus: 400,
    errorCode: "VALIDATION_ERROR",
    message: "The same time was picked twice. Pick each time once.",
  });
  expect(lockPickedSlots).not.toHaveBeenCalled();
});
