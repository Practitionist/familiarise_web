/**
 * The allocator classifies a failure by its error class (the stable code each
 * lock error carries), never by message text: a locking-service outage is a
 * 503 fault that reaches Sentry as a warning, contention is a 409 answer, and
 * an error whose message merely mentions a "lock" is not contention.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/no-open-dispute.vt";
import "./setup.vt";

// appointmentlock pulls @upstash/redis (ESM-only uncrypto); only its error
// classes are under test.
vi.mock("../../lib/redis", () => ({
  __esModule: true,
  default: {},
  withCircuitBreaker: (fn: () => unknown) => fn(),
  checkRedisHealth: vi.fn().mockResolvedValue(true),
}));
const mockReportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReportSentryError(...args),
}));
const mockFlushNotificationsAfter = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: (...args: unknown[]) =>
    mockFlushNotificationsAfter(...args),
}));
const mockNotifyOverageDue = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/billing/overage-settlement", () => ({
  notifyOverageDueAfterCommit: (...args: unknown[]) =>
    mockNotifyOverageDue(...args),
}));
const mockAutoAllocate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/allocation/modes/auto", () => ({
  autoAllocate: (...args: unknown[]) => mockAutoAllocate(...args),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    // The allocator counts what the event already holds to record how it was scheduled.
    appointmentOccurrence: { count: vi.fn().mockResolvedValue(0) },
    appointment: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));

import { allocate } from "@/lib/booking/allocation";
import { classifyError } from "@/lib/booking/allocation/classify";
import {
  AppointmentBusyError,
  AutoAllocateBusyError,
  BookingLockUnavailableError,
  ConsulteeBookingBusyError,
  LockContentionError,
} from "@/utils/appointmentlock";
import { SearchTimeoutError } from "@/utils/scheduling-engine/errors";
import { RequestBudgetSpentError } from "@/lib/api/request-budget";

/** Prisma's P2028 for an interactive transaction, with its own wording. */
const p2028 = (text: string) =>
  Object.assign(new Error(`Transaction API error: ${text}`), { code: "P2028" });
/** A write that certainly did not commit for want of time. */
const OUT_OF_TIME: ReadonlyArray<[what: string, error: Error]> = [
  [
    "the request budget spent before the write",
    new RequestBudgetSpentError("the allocation"),
  ],
  ["a transaction rolled back past its timeout", p2028("expired transaction")],
  [
    "a transaction never given a connection",
    p2028("Unable to start a transaction in the given time"),
  ],
];

describe("classifyError — by class, not substring", () => {
  it("maps a locking-service outage to 503 BOOKING_LOCK_UNAVAILABLE", () => {
    expect(
      classifyError(new BookingLockUnavailableError("auto-allocate")),
    ).toEqual({ errorCode: "BOOKING_LOCK_UNAVAILABLE", httpStatus: 503 });
  });

  it.each([
    ["auto-allocate busy", new AutoAllocateBusyError()],
    ["consultee busy", new ConsulteeBookingBusyError()],
    ["appointment busy", new AppointmentBusyError("appt-1")],
    ["raw contention", new LockContentionError("slot-booking:x", 3)],
  ])("maps %s to 409 LOCK_CONTENTION", (_label, error) => {
    expect(classifyError(error)).toEqual({
      errorCode: "LOCK_CONTENTION",
      httpStatus: 409,
    });
  });

  it("never reads contention from message text", () => {
    expect(
      classifyError(new TypeError("Cannot read properties of blockStart")),
    ).toEqual({ errorCode: "UNKNOWN_ERROR", httpStatus: 500 });
    expect(classifyError(new Error("Lock contention: in progress"))).toEqual({
      errorCode: "UNKNOWN_ERROR",
      httpStatus: 500,
    });
  });

  it.each(OUT_OF_TIME)("maps %s to the 409 busy answer, not a 500", (_w, e) => {
    expect(classifyError(e)).toEqual({
      errorCode: "LOCK_CONTENTION",
      httpStatus: 409,
    });
  });

  it("maps a truncated search to 503 SEARCH_TIMEOUT", () => {
    expect(classifyError(new SearchTimeoutError())).toEqual({
      errorCode: "SEARCH_TIMEOUT",
      httpStatus: 503,
    });
  });
});

describe("allocate() — outage reporting and copy", () => {
  beforeEach(() => {
    mockReportSentryError.mockReset();
    mockAutoAllocate.mockReset();
  });

  it.each([
    ["the learner's calendar", new ConsulteeBookingBusyError(), /learner's/],
    ["this booking", new AppointmentBusyError("appt-1"), /this booking/],
  ])("says %s is what is busy", async (_what, error, copy) => {
    mockAutoAllocate.mockRejectedValue(error);
    const result = await allocate({
      eventType: "consultation",
      eventId: "c-1",
      mode: "auto",
    });
    expect(result).toMatchObject({ errorCode: "LOCK_CONTENTION" });
    expect(result.error).toMatch(copy);
  });

  it("answers a Redis outage with 503, plain retry copy and a Sentry warning", async () => {
    mockAutoAllocate.mockRejectedValue(
      new BookingLockUnavailableError("auto-allocate"),
    );
    const result = await allocate({
      eventType: "consultation",
      eventId: "c-1",
      mode: "auto",
    });
    expect(result).toMatchObject({
      success: false,
      errorCode: "BOOKING_LOCK_UNAVAILABLE",
      httpStatus: 503,
    });
    expect(result.error).not.toMatch(/auto-allocate|lock/i);
    expect(mockReportSentryError).toHaveBeenCalledWith(
      expect.any(BookingLockUnavailableError),
      expect.objectContaining({ expected: false, level: "warning" }),
    );
  });

  it.each(OUT_OF_TIME)(
    "answers %s as nothing changed and retryable, reported as a warning",
    async (_what, error) => {
      mockAutoAllocate.mockRejectedValue(error);
      const result = await allocate({
        eventType: "consultation",
        eventId: "c-1",
        mode: "auto",
      });
      expect(result).toMatchObject({
        success: false,
        errorCode: "LOCK_CONTENTION",
        httpStatus: 409,
        error:
          "We ran out of time before saving these times, so nothing was changed. Please try again in a moment.",
      });
      expect(mockReportSentryError).toHaveBeenCalledWith(
        error,
        expect.objectContaining({ expected: false, level: "warning" }),
      );
    },
  );

  it("never tells the expert about 'your account' when the client's key is busy", async () => {
    mockAutoAllocate.mockRejectedValue(new ConsulteeBookingBusyError());
    const result = await allocate({
      eventType: "consultation",
      eventId: "c-1",
      mode: "auto",
    });
    expect(result.httpStatus).toBe(409);
    expect(result.errorCode).toBe("LOCK_CONTENTION");
    expect(result.error).not.toMatch(/your account/i);
    expect(mockReportSentryError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ expected: true }),
    );
  });
});

describe("allocate() — a step that fails after the commit", () => {
  const cutForTime = p2028("expired transaction");
  const committed = { success: true, appointmentIds: ["apt-1"] };
  const allocateCommitted = () =>
    allocate({ eventType: "consultation", eventId: "c-1", mode: "auto" });

  beforeEach(() => {
    mockReportSentryError.mockReset();
    mockAutoAllocate.mockReset();
    mockFlushNotificationsAfter.mockReset();
    mockNotifyOverageDue.mockReset();
  });

  it("keeps the committed result when the email flush throws, reported as a warning and never as nothing changed", async () => {
    mockAutoAllocate.mockResolvedValue({
      ...committed,
      stagedNotices: { emails: [{ rows: [], emailType: "BOOKED" }] },
    });
    mockFlushNotificationsAfter.mockRejectedValue(cutForTime);

    await expect(allocateCommitted()).resolves.toEqual(committed);
    expect(mockReportSentryError).toHaveBeenCalledTimes(1);
    expect(mockReportSentryError).toHaveBeenCalledWith(
      cutForTime,
      expect.objectContaining({ op: "allocate.notices", level: "warning" }),
    );
  });

  it("keeps the committed result when the overage notice throws, reported as a warning", async () => {
    mockAutoAllocate.mockResolvedValue({
      ...committed,
      overageNotice: { overageEventId: "ov-1" },
    });
    mockNotifyOverageDue.mockImplementation(() => {
      throw cutForTime;
    });

    await expect(allocateCommitted()).resolves.toEqual(committed);
    expect(mockReportSentryError).toHaveBeenCalledTimes(1);
    expect(mockReportSentryError).toHaveBeenCalledWith(
      cutForTime,
      expect.objectContaining({
        op: "allocate.overage-notice",
        level: "warning",
      }),
    );
  });
});
