/**
 * Lock order event checkout → appointment → auto-allocate → consultee → slot
 * batch: a webinar or class plans under its checkout key, an event that already
 * has its booking wrapper runs under that wrapper's appointment lock, and a
 * caller that already holds it hands it over instead.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./setup.vt";

const mockFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    // The allocator counts what the event already holds to record how it was scheduled.
    appointmentOccurrence: { count: vi.fn().mockResolvedValue(0) },
    appointment: { findFirst: (...a: unknown[]) => mockFindFirst(...a) },
  },
}));
const mockOrder: string[] = vi.hoisted(() => []);
vi.mock("../../utils/appointmentlock", () => ({
  REQUEST_PATH_RETRY_CONFIG: undefined,
  ALLOCATOR_LOCK_RETRY_CONFIG: undefined,
  withEventCheckoutLock: vi.fn(
    async (
      key: { appointmentType: string; eventId: string } | null,
      fn: (renew: () => Promise<void>) => Promise<unknown>,
    ) => {
      if (key) mockOrder.push(`event:${key.appointmentType}:${key.eventId}`);
      return fn(async () => undefined);
    },
  ),
  withAppointmentLock: vi.fn(
    async (id: string, fn: (lock: unknown) => Promise<unknown>) => {
      mockOrder.push(`lock:${id}`);
      return fn({ key: `appointment-lock:${id}` });
    },
  ),
  renewAppointmentLock: vi.fn(async () => {
    mockOrder.push("renew");
    return true;
  }),
}));
vi.mock("../../lib/booking/allocation/modes/auto", () => ({
  autoAllocate: vi.fn(async () => {
    mockOrder.push("allocate");
    return { success: true, appointments: [] };
  }),
}));
vi.mock("../../lib/booking/allocation/modes/manual", () => ({
  manualAllocate: vi.fn(),
}));
vi.mock("../../lib/booking/allocation/modes/use-requested", () => ({
  useRequestedSlots: vi.fn(),
}));

import { allocate } from "@/lib/booking/allocation/allocate";
import {
  withAppointmentLock,
  withEventCheckoutLock,
  type ApprovalLock,
} from "@/utils/appointmentlock";
import { autoAllocate } from "@/lib/booking/allocation/modes/auto";
import { requestDeadline } from "@/lib/api/request-budget";

beforeEach(() => {
  mockOrder.length = 0;
  mockFindFirst.mockReset();
});

it("allocates an existing booking under its appointment lock", async () => {
  mockFindFirst.mockResolvedValue({ id: "appt-1" });

  const result = await allocate({
    eventType: "consultation",
    eventId: "cons-1",
    mode: "auto",
  });

  expect(result.success).toBe(true);
  expect(mockOrder).toEqual(["lock:appt-1", "allocate"]);
});

it("renews the grant a reschedule accept already holds instead of re-acquiring it", async () => {
  await allocate({
    eventType: "consultation",
    eventId: "cons-1",
    mode: "auto",
    heldAppointmentLock: { key: "appointment-lock:appt-1" } as ApprovalLock,
  });

  expect(mockOrder).toEqual(["renew", "allocate"]);
  expect(mockFindFirst).not.toHaveBeenCalled();
});

it("holds only the checkout key when the event has no booking yet", async () => {
  mockFindFirst.mockResolvedValue(null);

  await allocate({ eventType: "webinar", eventId: "web-1", mode: "auto" });

  expect(mockOrder).toEqual(["event:WEBINAR:web-1", "allocate"]);
});

it("re-plans a class under its checkout key before its appointment lock", async () => {
  mockFindFirst.mockResolvedValue({ id: "appt-1" });

  await allocate({ eventType: "class", eventId: "class-1", mode: "auto" });

  expect(mockOrder).toEqual(["event:CLASS:class-1", "lock:appt-1", "allocate"]);
});

describe("under the caller's request deadline", () => {
  const startedAt = Date.now() - 3_000;
  const deadline = requestDeadline(startedAt);
  /** Each tier's wait ends in time for the write to start: 2 s before the deadline. */
  const endsBeforeTheWrite = expect.objectContaining({
    deadlineAt: deadline.until - 2_000,
  });

  it("both lock tiers stop waiting in time for the write, and the mode runs on the same deadline", async () => {
    mockFindFirst.mockResolvedValue({ id: "appt-1" });

    await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
      deadline,
    });

    expect(
      vi.mocked(withEventCheckoutLock, { deep: true }).mock.calls.at(-1)?.[2],
    ).toEqual(endsBeforeTheWrite);
    expect(
      vi.mocked(withAppointmentLock, { deep: true }).mock.calls.at(-1)?.[2],
    ).toEqual(endsBeforeTheWrite);
    expect(
      vi.mocked(autoAllocate, { deep: true }).mock.calls.at(-1)?.at(-1),
    ).toMatchObject({
      deadline,
    });
  });

  it("a deadline already spent takes no lock and answers the 409 busy answer", async () => {
    const order = mockOrder.length;

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
      deadline: requestDeadline(Date.now() - 21_000),
    });

    expect(result).toMatchObject({
      success: false,
      errorCode: "LOCK_CONTENTION",
      httpStatus: 409,
    });
    expect(mockOrder).toHaveLength(order);
  });
});
