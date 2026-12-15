/**
 * @jest-environment node
 */

// Invariant: manual allocation refuses the same half-hour sent twice with a
// typed 400 that says so, before it takes the slot batch or writes anything.

jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("../../lib/booking/allocation/idempotency", () => ({
  findIdempotentAllocation: jest.fn(async () => null),
}));
jest.mock("../../lib/booking/allocation/identity", () => ({
  getConsultantProfileId: jest.fn(async () => "cp-1"),
  getConsulteeUserId: jest.fn(async () => null),
  getEventRelationField: jest.fn(),
}));
jest.mock("../../lib/booking/allocation/guards", () => ({
  ...jest.requireActual("../../lib/booking/allocation/guards"),
  probeConfirmedOverlap: jest.fn(async () => undefined),
  mustBeUnscheduled: jest.fn(() => false),
}));
jest.mock("../../lib/booking/allocation/event-data", () => ({
  ...jest.requireActual("../../lib/booking/allocation/event-data"),
  fetchEventData: jest.fn(async () => ({
    consultant: { id: "cp-1" },
    config: { sessionDurationInHours: 0.5 },
    consulteeUserId: null,
    organizationId: null,
    planId: "plan-1",
    settled: false,
    checkoutInProgress: false,
  })),
}));
jest.mock("../../utils/appointmentlock", () => ({
  ...jest.requireActual("../fixtures/lock-mocks").lockDoubles(),
  lockAutoAllocate: jest.fn(async () => ({ key: "auto", token: "t" })),
  unlockAutoAllocate: jest.fn(async () => undefined),
}));
jest.mock("../../lib/booking/allocation/slot-batch", () => ({
  ...jest.requireActual("../../lib/booking/allocation/slot-batch"),
  lockPickedSlots: jest.fn(),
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
