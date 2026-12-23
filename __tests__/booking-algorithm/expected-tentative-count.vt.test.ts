/**
 * #1012 — expectedTentativeSlotCount stale-tab reschedule precondition.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "../fixtures/no-open-dispute.vt";
import "../fixtures/host-time-locks-free.vt";
import "./setup.vt";
import "../fixtures/allocator-world.vt";
import "../fixtures/allocator-coverage-free.vt";
import {
  mockRevalidateConflictsFn,
  mockValidateFn,
} from "../fixtures/allocator-world.vt";

import prisma from "@/lib/prisma";
import { allocate } from "@/lib/booking/allocation";

const mockPrisma = prisma as unknown as {
  $transaction: Mock;
  mentorship: { findUnique: Mock };
  appointment: { findMany: Mock; findFirst: Mock };
  appointmentOccurrence: { count: Mock };
};

const FUTURE_SLOTS = ["2026-08-03T09:00:00.000Z", "2026-08-03T09:30:00.000Z"];

const richSubscription = {
  mentorshipPlan: {
    expertProfileId: "cp-1",
    expertProfile: {
      user: { id: "consultant-user-1" },
      scheduleType: "WEEKLY",
      availabilityWindowsWeekly: [],
      availabilityWindowsCustom: [],
    },
    durationInMonths: 1,
    sessionsPerWeek: 1,
    sessionDurationInHours: 1,
    totalSessions: 1,
  },
  requestedBy: { user: { id: "user-1" } },
  appointments: [],
  schedulingPeriodStartsAt: new Date("2026-08-02T00:00:00.000Z"),
  schedulingPeriodEndsAt: new Date("2026-08-29T23:59:59.000Z"),
  schedulingTimezone: "Asia/Kolkata",
  // A plan end well ahead of the real clock: these rows are mid-plan.
  planEndsAt: new Date("2099-01-01T00:00:00.000Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.mentorship.findUnique.mockResolvedValue(richSubscription);
  mockPrisma.appointment.findFirst.mockResolvedValue(null);
  mockPrisma.appointmentOccurrence.count.mockResolvedValue(0);
});

describe("#1012 expectedTentativeSlotCount", () => {
  it("returns 409 when the page's tentative count no longer matches", async () => {
    // First tab already finished: zero tentative, one confirmed hour (#1554 —
    // one occurrence row per held call, so the count is in rows, not atoms).
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "appt-1",
        occurrences: [
          {
            id: "s1",
            ordinal: 1,
            startsAt: new Date(FUTURE_SLOTS[0]),
            endsAt: new Date("2026-08-03T10:00:00.000Z"),
            isTentative: false,
          },
        ],
      },
    ]);

    const result = await allocate({
      eventType: "subscription",
      eventId: "sub-1",
      mode: "manual",
      slots: FUTURE_SLOTS,
      // Stale tab still thinks the reschedule has 1 tentative occurrence.
      expectedTentativeSlotCount: 1,
    });

    expect(result.success).toBe(false);
    expect(result.httpStatus).toBe(409);
    // Clients branch on this code, never on the sentence.
    expect(result.errorCode).toBe("RESCHEDULE_STATE_CHANGED");
    expect(result.error).toMatch(/Reschedule state changed/);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("proceeds past the precondition when the tentative count matches", async () => {
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "appt-1",
        occurrences: [
          {
            id: "s1",
            ordinal: 1,
            startsAt: new Date(FUTURE_SLOTS[0]),
            endsAt: new Date("2026-08-03T10:00:00.000Z"),
            isTentative: true,
          },
        ],
      },
    ]);

    // Validation will fail later (incomplete mock fixture) — we only assert
    // that the #1012 guard did NOT 409 on a matching count.
    mockValidateFn.mockResolvedValue({
      isValid: false,
      errors: ["fixture incomplete"],
      warnings: [],
    });

    const result = await allocate({
      eventType: "subscription",
      eventId: "sub-1",
      mode: "manual",
      slots: FUTURE_SLOTS,
      expectedTentativeSlotCount: 1,
    });

    expect(result.httpStatus).not.toBe(409);
    expect(result.error ?? "").not.toMatch(/Reschedule state changed/);
  });

  it("skips the precondition when expectedTentativeSlotCount is omitted", async () => {
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "appt-1",
        occurrences: [
          {
            id: "s1",
            startsAt: new Date(FUTURE_SLOTS[0]),
            endsAt: new Date("2026-08-03T10:00:00.000Z"),
            isTentative: false,
          },
        ],
      },
    ]);
    mockValidateFn.mockResolvedValue({
      isValid: false,
      errors: ["fixture incomplete"],
      warnings: [],
    });

    const result = await allocate({
      eventType: "subscription",
      eventId: "sub-1",
      mode: "manual",
      slots: FUTURE_SLOTS,
    });

    expect(result.error ?? "").not.toMatch(/Reschedule state changed/);
  });

  it("re-asserts the tentative count inside the write transaction", async () => {
    // Pre-txn view still matches (1 tentative) so we enter the write txn;
    // inside the txn another tab already confirmed — in-txn re-read 409s.
    const matchingTentative = [
      {
        id: "appt-1",
        occurrences: [
          {
            id: "s1",
            ordinal: 1,
            startsAt: new Date(FUTURE_SLOTS[0]),
            endsAt: new Date("2026-08-03T10:00:00.000Z"),
            isTentative: true,
          },
        ],
      },
    ];
    const confirmedAfterRace = [
      {
        id: "appt-1",
        occurrences: [
          {
            id: "s1",
            ordinal: 1,
            startsAt: new Date(FUTURE_SLOTS[0]),
            endsAt: new Date("2026-08-03T10:00:00.000Z"),
            isTentative: false,
          },
        ],
      },
    ];
    mockPrisma.appointment.findMany.mockResolvedValue(matchingTentative);
    mockValidateFn.mockResolvedValue({
      isValid: true,
      errors: [],
      warnings: [],
    });
    mockRevalidateConflictsFn.mockResolvedValue({
      isValid: true,
      errors: [],
      warnings: [],
    });

    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          $executeRaw: vi.fn().mockResolvedValue(1),
          appointment: {
            findMany: vi.fn().mockResolvedValue(confirmedAfterRace),
            findFirst: vi.fn().mockResolvedValue(null),
          },
          appointmentOccurrence: {
            count: vi.fn().mockResolvedValue(0),
          },
        };
        return fn(tx);
      },
    );

    const result = await allocate({
      eventType: "subscription",
      eventId: "sub-1",
      mode: "manual",
      slots: FUTURE_SLOTS,
      expectedTentativeSlotCount: 1,
    });

    expect(result.success).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(result.error).toMatch(/Reschedule state changed/);
    expect(mockPrisma.$transaction).toHaveBeenCalled();
  });
});
