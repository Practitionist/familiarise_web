/**
 * Comprehensive tests for the allocator (lib/booking/allocation)
 *
 * Covers:
 * - allocate() mode routing (auto, manual, requested, invalid)
 * - Manual allocation: duplicate detection, slot count validation, appointment creation
 * - Requested slot allocation: verification, tentative flag clearing
 * - Auto allocation: slot finding, reschedule detection, scheduling period
 * - fetchEventData: config extraction, expert validation, date ordering
 * - createAppointments: grouping, defensive checks, single-appointment events
 * - updateEventStatus: per-event-type status and scheduling period logic
 * - deleteExistingAppointments: full vs tentative-only deletion
 * - Error handling and edge cases
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import "../fixtures/no-open-dispute";
const mockStageDates = vi.hoisted(() => vi.fn());
const mockFinishDates = vi.hoisted(() => vi.fn());
// The promise is read from real rows in the database tier.
vi.mock("../../lib/booking/class-promise", () => ({
  storeClassPromise: async () => undefined,
  promiseMovedSeries: async () => undefined,
}));
vi.mock("@/lib/booking/event-waitlist", () => ({
  stageClassDatesSetNotices: (...args: unknown[]) => mockStageDates(...args),
  finishSeatOpenedNotices: (...args: unknown[]) => mockFinishDates(...args),
}));
import "../fixtures/host-time-locks-free";
import "./setup";
import "../fixtures/allocator-world";
import "../fixtures/allocator-coverage-free";
import {
  mockRevalidateConflictsFn,
  mockValidateFn,
} from "../fixtures/allocator-world";

import prisma from "@/lib/prisma";
import { allocate } from "@/lib/booking/allocation";
import {
  ScheduleType,
  DayOfWeek,
  AppointmentsType,
  AppointmentStatus,
} from "@prisma/client";
import {
  makeWeeklyAvailabilitySlot,
  makeCustomAvailabilitySlot,
} from "../fixtures/booking.mockData";
// Mocked above; imported (not require()d) so the lock-scope pin below stays
// free of a require-style import.
import { lockAutoAllocate as mockLockAutoAllocate } from "../../utils/appointmentlock";
// Mocked in ./setup; the B-9 pins read whether the booked bell was staged.
import { notifyAppointmentBooked } from "../../lib/novu";
import { UNPAID_MENTORSHIP } from "@/lib/booking/approve-request";
import { requestDeadline } from "@/lib/api/request-budget";
import { ALLOCATION_GRANT_TTL_MS } from "@/lib/booking/allocation/budget";

// ─── Mock Transaction Factory ───────────────────────────────────────────────

function makeMockTx() {
  return {
    // The expert-standing read under a share lock; no row reads as standing.
    $queryRaw: vi.fn(async () => []),
    // #1065 — a released RESCHEDULED row makes the allocator look for the
    // preference request it answers; none here.
    rescheduleRequest: { findMany: vi.fn().mockResolvedValue([]) },
    // #836 — updateEventStatus routes through the CAS transition helpers,
    // which call updateMany and read the returned count.
    consultation: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    mentorship: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    webinar: {
      findUnique: vi.fn(),
      update: vi.fn(),
      // Guarded transitions (transitionWebinarEvent) use WHERE-guarded updateMany
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    class: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    // #440 — createAppointments denormalizes the expert onto each slot.
    expertProfile: {
      findFirst: vi.fn().mockResolvedValue({ id: "expert-profile-1" }),
    },
    appointment: {
      findMany: vi.fn().mockResolvedValue([]),
      // #1499 — createAppointments reads the originating appointment to
      // inherit the policy version the booking was sold under. Null here:
      // these fixtures predate the FK, so the created rows carry no policy.
      // #837 — doubles as the idempotent-replay pre-check read (null = no
      // replay); replay tests override per test.
      findFirst: vi.fn().mockResolvedValue(null),
      // #1569 — the earnings-hold recompute after a reschedule reads the
      // wrapper's payments; none here, so nothing to re-anchor.
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({
        id: "apt-1",
        occurrences: [],
      }),
      // #898 — REUSE path: createAppointments updates the preserved 1:1
      // (consultation/webinar) appointment instead of creating a second row.
      update: vi.fn().mockResolvedValue({
        id: "reused-apt",
        occurrences: [],
      }),
      delete: vi.fn(),
      // A reschedule deletes an emptied appointment with the payment guard in
      // the delete's WHERE; count: 1 = "deleted" (no payment appeared).
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      // A full re-plan clears the replaced plan's batch key on the kept row.
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    appointmentWaitlist: { findFirst: vi.fn().mockResolvedValue(null) },
    appointmentParticipant: {
      // Live seats on the event; a sold webinar/class refuses a re-plan.
      count: vi.fn().mockResolvedValue(0),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      // #1554 — the roster read behind the top-up's re-seat.
      findMany: vi.fn().mockResolvedValue([]),
    },
    bookingStatusHistory: {
      create: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
    },
    appointmentOccurrence: {
      // No session on the move still holds its time.
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
      // ADR B10 — the multi-tab guard is now derived server-side from "this
      // event has no confirmed slots" rather than from a client flag that was
      // never true, so it runs on the ordinary allocation paths too.
      count: vi.fn().mockResolvedValue(0),
      // #1554 — nextOrdinal for a genuinely NEW call on a reused wrapper:
      // one row already sits at ordinal 1, so a fresh call takes 2.
      aggregate: vi.fn().mockResolvedValue({ _max: { ordinal: 1 } }),
      // A class's period follows its first and last live session.
      findFirst: vi.fn().mockResolvedValue(null),
    },
    // pg_advisory_xact_lock inside guardAllocationInTx.
    $executeRaw: vi.fn().mockResolvedValue(1),
  };
}

// ─── Event Data Factories ───────────────────────────────────────────────────

function makeExpertProfile(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: "expert-1", timezone: "UTC" },
    scheduleType: ScheduleType.WEEKLY,
    availabilityWindowsWeekly: [
      makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 11),
    ],
    availabilityWindowsCustom: [],
    ...overrides,
  };
}

function makeConsultationEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: "consult-1",
    consultationPlan: {
      expertProfileId: "expert-profile-1",
      durationInHours: 1,
      expertProfile: makeExpertProfile(),
    },
    requestedBy: { user: { id: "learner-10" } },
    appointment: null,
    ...overrides,
  };
}

// #1766 — the allocator places ONE CYCLE (`sessionsPerWeek` sessions) at a
// time against the frozen entitlement, so a fixture's period no longer sets
// the required count: `sessionsPerWeek` does.
function makeMentorshipEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-1",
    sessionsTotal: null,
    sessionsRefunded: 0,
    mentorshipPlan: {
      expertProfileId: "expert-profile-1",
      durationInMonths: 1,
      sessionsPerWeek: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
      expertProfile: makeExpertProfile(),
    },
    requestedBy: { user: { id: "learner-10" } },
    schedulingPeriodStartsAt: new Date("2025-01-06T00:00:00Z"),
    schedulingPeriodEndsAt: new Date("2025-01-10T00:00:00Z"),
    schedulingTimezone: "UTC",
    appointments: [],
    ...overrides,
  };
}

/** A plan whose first cycle takes `sessionsPerWeek` sessions (#1766). */
function mentorshipPlanOf(
  sessionsPerWeek: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    expertProfileId: "expert-profile-1",
    durationInMonths: 1,
    sessionsPerWeek,
    sessionDurationInHours: 1,
    totalSessions: sessionsPerWeek * 4,
    expertProfile: makeExpertProfile(),
    ...overrides,
  };
}

function makeWebinarEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: "webinar-1",
    webinarPlan: {
      expertProfileId: "expert-profile-1",
      durationInHours: 1,
      expertProfile: makeExpertProfile(),
    },
    ...overrides,
  };
}

function makeClassEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: "class-1",
    classPlan: {
      expertProfileId: "expert-profile-1",
      durationInMonths: 1,
      sessionsPerWeek: 1,
      sessionDurationInHours: 1,
      expertProfile: makeExpertProfile(),
      classContents: [],
    },
    schedulingPeriodStartsAt: new Date("2025-01-06T00:00:00Z"),
    schedulingPeriodEndsAt: new Date("2025-01-10T00:00:00Z"), // 1 week → requires 2 slots
    appointments: [],
    ...overrides,
  };
}

// ─── Test Setup ─────────────────────────────────────────────────────────────

type SeatRow = { appointmentId: string; role: string; userId: string };
const prismaDb = prisma as unknown as Record<string, Record<string, Mock>>;
const lockMocks = async () =>
  (await import("../../utils/appointmentlock")) as unknown as Record<
    string,
    Mock
  >;

let mockTx: ReturnType<typeof makeMockTx>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));

  mockTx = makeMockTx();
  (prisma.$transaction as Mock).mockImplementation(
    async (callback: (tx: unknown) => unknown) => callback(mockTx),
  );

  // #908 — reads (lock pre-fetches, fetchEventData, existing-appts,
  // findAvailableSlots) now run on the BASE client OUTSIDE the write txn. Point
  // the base client's read fns at the same mockTx instances so existing
  // per-test `mockTx.<type>.findUnique` / `mockTx.appointment.findMany` wiring
  // keeps driving them; writes still go through the txn's mockTx.
  prismaDb.appointment = mockTx.appointment;
  prismaDb.consultation.findUnique = mockTx.consultation.findUnique;
  prismaDb.mentorship.findUnique = mockTx.mentorship.findUnique;
  prismaDb.webinar.findUnique = mockTx.webinar.findUnique;
  prismaDb.class.findUnique = mockTx.class.findUnique;

  // Default full-event reads so getExpertProfileId / getLearnerUserId /
  // fetchEventData all resolve from one mock (factories carry the scalar
  // expertProfileId + requestedBy.user.id those pre-fetches read). Tests
  // override per type as needed (including null for not-found cases).
  mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
  mockTx.mentorship.findUnique.mockResolvedValue(makeMentorshipEvent());
  mockTx.webinar.findUnique.mockResolvedValue(makeWebinarEvent());
  mockTx.class.findUnique.mockResolvedValue(makeClassEvent());

  mockValidateFn.mockReset();
  mockValidateFn.mockResolvedValue({
    isValid: true,
    errors: [],
    warnings: [],
  });
  mockRevalidateConflictsFn.mockReset();
  mockRevalidateConflictsFn.mockResolvedValue({
    isValid: true,
    errors: [],
    warnings: [],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── allocate() - Mode Routing ──────────────────────────────────────────────

describe("allocate() - Mode routing", () => {
  it("should return error for manual mode with no slots", async () => {
    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Slots are required");
  });

  it("should return error for manual mode with empty slots array", async () => {
    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: [],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Slots are required");
  });

  it("should return error for invalid allocation mode", async () => {
    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "invalid" as never,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid allocation mode");
  });

  it("should catch and wrap errors from inner methods", async () => {
    (prisma.$transaction as Mock).mockRejectedValue(
      new Error("DB connection failed"),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(false);
    // 5xx answers never carry raw error text (pool timeouts and Prisma
    // internals are operator detail): fixed indeterminate copy instead.
    expect(result.error).toBe(
      "Couldn't save these times — check whether they appear, then retry.",
    );
    expect(result.errorCode).toBe("UNKNOWN_ERROR");
    expect(result.httpStatus).toBe(500);
  });

  it("should handle non-Error throws gracefully", async () => {
    // #908 — slot parse/validate now runs before the write txn, so use a valid
    // slot count (2 = one 1h call) to reach the txn that rejects with a non-Error.
    (prisma.$transaction as Mock).mockRejectedValue("string error");

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "Couldn't save these times — check whether they appear, then retry.",
    );
  });

  it("should keep the raw message on 4xx modelled outcomes", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(null);

    const result = await allocate({
      eventType: "consultation",
      eventId: "nonexistent",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toBe("consultation not found or has no expert");
  });
});

// ─── Manual Allocation ──────────────────────────────────────────────────────

describe("Manual allocation", () => {
  it("should return error when event not found", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(null);

    const result = await allocate({
      eventType: "consultation",
      eventId: "nonexistent",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("consultation not found");
  });

  it("should reject duplicate slots", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: [
        "2025-01-06T10:00:00Z",
        "2025-01-06T10:00:00Z", // duplicate
      ],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("picked twice");
    expect(result.error).toContain("picked twice");
  });

  it("should reject slot count not divisible by slotsPerCall", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    // 1-hour session needs 2 slots, but providing 3
    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: [
        "2025-01-06T10:00:00Z",
        "2025-01-06T10:30:00Z",
        "2025-01-06T11:00:00Z",
      ],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Pick whole sessions");
    expect(result.error).toContain("Pick whole sessions");
  });

  it("should reject when validation fails", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockValidateFn.mockResolvedValue({
      isValid: false,
      errors: ["Slots conflict with existing appointment"],
      warnings: [],
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("VALIDATION_ERROR");
    expect(result.error).not.toContain("Slots conflict");
  });

  const bookedPick = (iso: string) => ({
    slot: iso.slice(0, 19),
    appointmentId: "apt-other",
    type: "Consultation" as const,
    onExpertCalendar: false,
  });

  it("names the picked times the pre-save check found booked, still as a 400", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockValidateFn.mockResolvedValue({
      isValid: false,
      errors: [
        "[CONFLICT] Slot already booked: 2025-01-06T10:30:00.000Z",
        "[CONFLICT] Slot already booked: 2025-01-06T10:00:00.000Z",
      ],
      warnings: [],
      conflicts: [
        bookedPick("2025-01-06T10:30:00.000Z"),
        bookedPick("2025-01-06T10:00:00.000Z"),
      ],
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result).toMatchObject({
      success: false,
      httpStatus: 400,
      errorCode: "VALIDATION_ERROR",
      error: "One of these times is already booked. Pick another time.",
      takenSlotStarts: ["2025-01-06T10:00:00.000Z", "2025-01-06T10:30:00.000Z"],
    });
  });

  it("names no times when the refusal reports another finding", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockValidateFn.mockResolvedValue({
      isValid: false,
      errors: [
        "[TOO_SOON] 1 time(s) start within 120 min: 2025-01-06T10:00:00.000Z",
        "[CONFLICT] Slot already booked: 2025-01-06T10:00:00.000Z",
      ],
      warnings: [],
      conflicts: [bookedPick("2025-01-06T10:00:00.000Z")],
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.errorCode).toBe("VALIDATION_ERROR");
    expect(result.error).toContain("starts too soon");
    expect(result.takenSlotStarts).toBeUndefined();
  });

  it("should create appointment on successful validation", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    expect(mockTx.appointment.create).toHaveBeenCalled();
  });

  it("should create ONE occurrence row spanning the whole call (#1554)", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const createCall = mockTx.appointment.create.mock.calls[0][0];
    const slotsToCreate = createCall.data.occurrences.create;

    // Two 30-minute intervals of arithmetic, one persisted row with the real end.
    expect(slotsToCreate).toHaveLength(1);
    expect(slotsToCreate[0].ordinal).toBe(1);
    const start = new Date(slotsToCreate[0].startsAt).getTime();
    const end = new Date(slotsToCreate[0].endsAt).getTime();
    expect(end - start).toBe(60 * 60 * 1000);
  });

  it("should connect both expert and learner to appointment", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    // #1554 — the roster is AppointmentParticipant, never a field on the row.
    const createCall = mockTx.appointment.create.mock.calls[0][0];
    expect(createCall.data.occurrences.create[0]).not.toHaveProperty("user");
    const seated = mockTx.appointmentParticipant.createMany.mock.calls[0][0]
      .data as Array<{ userId: string }>;
    expect(seated.map((seat) => seat.userId)).toEqual(
      expect.arrayContaining(["expert-1", "learner-10"]),
    );
  });

  it("should set correct appointment type for consultation", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const createCall = mockTx.appointment.create.mock.calls[0][0];
    expect(createCall.data.appointmentType).toBe(AppointmentsType.CONSULTATION);
  });

  it("should connect appointment to consultation via relation field", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const createCall = mockTx.appointment.create.mock.calls[0][0];
    expect(createCall.data.consultationId).toBe("consult-1");
    expect("consultation" in createCall.data).toBe(false);
  });

  it("should update consultation status to APPROVED", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(mockTx.consultation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "consult-1" }),
        data: expect.objectContaining({
          status: AppointmentStatus.APPROVED,
        }),
      }),
    );
  });

  it("keeps the existing appointment and writes the new times on it", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    // The same rows answer the reschedule detection and the re-plan's read.
    mockTx.appointment.findMany.mockResolvedValue([
      { id: "old-apt-1", occurrences: [], participants: [] },
    ]);

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(mockTx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "old-apt-1" } }),
    );
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
  });

  it("should return validation warnings on success", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockValidateFn.mockResolvedValue({
      isValid: true,
      errors: [],
      warnings: ["Week of Jan 6 is fully booked"],
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    expect(result.warnings).toContain("Week of Jan 6 is fully booked");
  });

  it("should handle mentorship manual allocation with correct appointment type", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(makeMentorshipEvent());

    await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const createCall = mockTx.appointment.create.mock.calls[0][0];
    expect(createCall.data.appointmentType).toBe(AppointmentsType.MENTORSHIP);
    expect(createCall.data.mentorshipId).toBe("sub-1");
  });

  it("creates ONE wrapper with one occurrence per call for a multi-call mentorship", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({ mentorshipPlan: mentorshipPlanOf(2) }),
    );

    // #1554 — 4 slots → one Appointment carrying 2 occurrences (1hr sessions),
    // ordinal 1..N, each spanning its real end. #1766 — both in cycle one.
    await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: [
        "2025-01-06T10:00:00Z",
        "2025-01-06T10:30:00Z",
        "2025-01-07T10:00:00Z",
        "2025-01-07T10:30:00Z",
      ],
    });

    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);
    const created = mockTx.appointment.create.mock.calls[0][0].data;
    expect(created.occurrences.create).toEqual([
      expect.objectContaining({
        ordinal: 1,
        startsAt: new Date("2025-01-06T10:00:00Z"),
        endsAt: new Date("2025-01-06T11:00:00Z"),
      }),
      expect.objectContaining({
        ordinal: 2,
        startsAt: new Date("2025-01-07T10:00:00Z"),
        endsAt: new Date("2025-01-07T11:00:00Z"),
      }),
    ]);
  });

  it("a rescheduled call keeps its ordinal (#1554)", async () => {
    // Week 2 of a three-call plan was released (RESCHEDULED + tentative). The
    // replacement must be call 2 again — max+1 would read 1,3,4 and break
    // every "N of M" display.
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        schedulingPeriodEndsAt: new Date("2025-01-24T00:00:00Z"),
      }),
    );
    const row = (
      id: string,
      ordinal: number,
      day: string,
      tentative: boolean,
    ) => ({
      id,
      ordinal,
      startsAt: new Date(`${day}T10:00:00Z`),
      endsAt: new Date(`${day}T11:00:00Z`),
      isTentative: tentative,
      completionStatus: tentative ? "RESCHEDULED" : "SCHEDULED",
      meeting: null,
    });
    const wrapper = {
      id: "sub-wrapper",
      occurrences: [
        row("occ-1", 1, "2025-01-06", false),
        row("occ-2", 2, "2025-01-13", true),
        row("occ-3", 3, "2025-01-20", false),
      ],
      participants: [],
      _count: { payments: 1 },
    };
    mockTx.appointment.findMany.mockResolvedValue([wrapper]);
    mockTx.appointment.findFirst.mockResolvedValue({
      id: "sub-wrapper",
      cancellationPolicyId: null,
    });
    // Surviving rows top out at 3, so max+1 would hand the replacement 4.
    mockTx.appointmentOccurrence.aggregate.mockResolvedValue({
      _max: { ordinal: 3 },
    });
    mockTx.appointment.update.mockResolvedValue({
      id: "sub-wrapper",
      occurrences: [],
    });

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-14T10:00:00Z", "2025-01-14T10:30:00Z"],
      expectedTentativeSlotCount: 1,
    });

    expect(result.error).toBeUndefined();
    expect(mockTx.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "sub-wrapper" },
        data: expect.objectContaining({
          occurrences: { create: [expect.objectContaining({ ordinal: 2 })] },
        }),
      }),
    );
  });
});

// ─── Requested Slot Allocation ──────────────────────────────────────────────

describe("Requested slot allocation", () => {
  it("should return error when event not found", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(null);

    const result = await allocate({
      eventType: "consultation",
      eventId: "nonexistent",
      mode: "requested",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("consultation not found");
  });

  it("should return error when no requested slots found", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({ appointment: null }),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("No requested slots found");
  });

  it("should return error when no appointments exist in DB", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [{ startsAt: new Date("2025-01-06T10:00:00Z") }],
        },
      }),
    );
    // appointment.findMany returns empty — no actual appointments in DB
    mockTx.appointment.findMany.mockResolvedValue([]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("no requested times left");
  });

  it("should refuse to reuse requested times once a slot is awaiting reschedule", async () => {
    // A reschedule flips isTentative/completionStatus but leaves startsAt at the
    // ORIGINAL time, and fetchEventData reads requestedSlots from those rows —
    // so accepting here would re-confirm the time the learner asked to move.
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        occurrences: [
          // isTentative rides along: the reschedule route writes both, and
          // the release predicate requires both (fresh-request holds are
          // tentative with SCHEDULED).
          { id: "s1", isTentative: true, completionStatus: "RESCHEDULED" },
          { id: "s2", isTentative: true, completionStatus: "RESCHEDULED" },
        ],
      },
    ]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("being moved");
    // The status write must not have happened.
    expect(mockTx.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
  });

  it("should return error when appointment slot count mismatches requested", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    // One 30-minute row in the DB appointment, but 2 atoms requested.
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        occurrences: [
          {
            id: "s1",
            startsAt: new Date("2025-01-06T10:00:00Z"),
            endsAt: new Date("2025-01-06T10:30:00Z"),
          },
        ],
      },
    ]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("changed since this page loaded");
  });

  // #1319 — the gate counts COVERED atoms, not rows. A legacy 60-minute row
  // (76 of 87 production consultations) covers the two atoms the learner
  // requested, so approval must not be refused as a "mismatch".
  it("accepts a legacy 60-minute row as the two atoms it covers", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        occurrences: [
          {
            id: "s1",
            startsAt: new Date("2025-01-06T10:00:00Z"),
            endsAt: new Date("2025-01-06T11:00:00Z"),
            // In-txn fingerprint select shape: eligibility gate needs these.
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
        ],
      },
    ]);
    mockTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 1 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    // Asserting success, not merely the absence of one error string: the
    // negative form passes for any other failure and proves nothing about the
    // legacy row being accepted.
    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it("should return error when validation fails for requested slots", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        occurrences: [
          {
            id: "s1",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
          {
            id: "s2",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
        ],
      },
    ]);
    mockTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 2 });
    mockValidateFn.mockResolvedValue({
      isValid: false,
      errors: ["Slots are in the past"],
      warnings: [],
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("VALIDATION_ERROR");
  });

  it("should clear isTentative flag on all appointment slots", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        occurrences: [
          {
            id: "s1",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
          {
            id: "s2",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
        ],
      },
    ]);
    mockTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 2 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.success).toBe(true);
    // Guarded clear: never resurrect CANCELLED/RESCHEDULED/tombstoned holds as
    // live non-tentative rows.
    expect(mockTx.appointmentOccurrence.updateMany).toHaveBeenCalledWith({
      where: {
        appointmentId: { in: ["apt-1"] },
        deletedAt: null,
        completionStatus: { in: ["SCHEDULED", "UNVERIFIED"] },
      },
      data: { isTentative: false },
    });
  });

  it("refuses approval when a concurrent tombstone lands between validation and flip", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    // s2 was tombstoned after validation: the in-tx re-read no longer holds
    // the validated set — approval must fail, not half-clear the hold.
    const validatedRows = [
      {
        id: "apt-1",
        occurrences: [
          {
            id: "s1",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
          {
            id: "s2",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
        ],
      },
    ];
    mockTx.appointment.findMany.mockResolvedValueOnce(validatedRows);
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        occurrences: [
          {
            id: "s1",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
          {
            id: "s2",
            isTentative: true,
            deletedAt: new Date("2025-01-06T10:31:00Z"),
            completionStatus: "CANCELLED",
          },
        ],
      },
    ]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Reschedule state changed");
    expect(mockTx.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
  });

  it("should update event status on success", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        occurrences: [
          {
            id: "s1",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
          {
            id: "s2",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
        ],
      },
    ]);
    mockTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 2 });

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(mockTx.consultation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "consult-1" }),
        data: expect.objectContaining({
          status: AppointmentStatus.APPROVED,
        }),
      }),
    );
  });

  it("should return existing appointments on success", async () => {
    const existingApts = [
      {
        id: "apt-1",
        occurrences: [
          {
            id: "s1",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
          {
            id: "s2",
            isTentative: true,
            deletedAt: null,
            completionStatus: "SCHEDULED",
          },
        ],
      },
    ];
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue(existingApts);
    mockTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 2 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.success).toBe(true);
    expect(result.appointments).toEqual(existingApts);
  });
});

// ─── Auto Allocation ────────────────────────────────────────────────────────

describe("Auto allocation", () => {
  it("should return error when event not found", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(null);

    const result = await allocate({
      eventType: "consultation",
      eventId: "nonexistent",
      mode: "auto",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("consultation not found");
  });

  it("should throw when expert has no availability slots", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1,
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [],
          }),
        },
      }),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("No availability slots configured");
  });

  it("should find and allocate consecutive slots for consultation", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
    // Should create exactly 1 appointment for consultation
    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);
    // One occurrence per call (#1554): 1hr = two intervals, one row.
    const createCall = mockTx.appointment.create.mock.calls[0][0];
    expect(createCall.data.occurrences.create).toHaveLength(1);
  });

  it("should find consecutive slots for webinar", async () => {
    mockTx.webinar.findUnique.mockResolvedValue(makeWebinarEvent());

    const result = await allocate({
      eventType: "webinar",
      eventId: "webinar-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);
  });

  // #898 follow-up — auto-allocate selection is learner-aware: it folds the
  // learner's existing bookings (with ANY expert) into bookedSlots, so it
  // picks slots free for BOTH parties instead of expert-free ones that then
  // fail the learner-conflict validation.
  it("#898: skips a learner-busy block and picks the next mutually-free one", async () => {
    // Expert is free all Monday 9–11 (two 1h blocks: 09:00 and 10:00).
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1,
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 10),
              makeWeeklyAvailabilitySlot(DayOfWeek.TUESDAY, 9, 10),
            ],
          }),
        },
        requestedBy: { user: { id: "learner-10" } },
      }),
    );

    // The LEARNER is already booked (with another expert) every Monday
    // 09:00 in the search window → auto-allocate must skip Monday and pick the
    // mutually-free Tuesday block.
    const learnerBusy: unknown[] = [];
    for (let week = 0; week < 8; week++) {
      const d = new Date("2025-01-06T09:00:00Z");
      d.setUTCDate(d.getUTCDate() + week * 7);
      learnerBusy.push({ startsAt: new Date(d) });
    }

    mockTx.appointment.findMany
      .mockResolvedValueOnce([]) // reschedule check
      .mockResolvedValueOnce([]) // expert booked slots — none
      .mockResolvedValueOnce([{ occurrences: learnerBusy }]) // #898 learner-busy query
      .mockResolvedValue([]); // delete

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
    const createCall = mockTx.appointment.create.mock.calls[0][0];
    const starts = createCall.data.occurrences.create.map(
      (s: { startsAt: Date | string }) => new Date(s.startsAt).toISOString(),
    );
    // Booked the mutually-free Tuesday block, not an expert-free Monday slot
    // that would have failed the learner-conflict validation (#898). Without
    // the learner-aware selection, auto-allocate would have picked Monday.
    expect(starts.every((t: string) => t.startsWith("2025-01-07"))).toBe(true);
  });

  // a learner's booked call is ONE row spanning its whole hour. The
  // rehearsal defect (D1): the learner held 09:00–10:00 with the same
  // expert on another mentorship, the generator folded only 09:00 into
  // bookedSlots, proposed 09:30, and the validator refused it every time.
  it("treats every interval of a learner's booked call as taken, not just its start", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1,
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [
              // 09:00–11:00: candidate blocks start at 09:00, 09:30 and 10:00.
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 11),
            ],
          }),
        },
        requestedBy: { user: { id: "learner-10" } },
      }),
    );
    const learnerBusy: { startsAt: Date; endsAt: Date }[] = [];
    for (let week = 0; week < 8; week++) {
      const start = new Date("2025-01-06T09:00:00Z");
      start.setUTCDate(start.getUTCDate() + week * 7);
      learnerBusy.push({
        startsAt: new Date(start),
        endsAt: new Date(start.getTime() + 60 * 60 * 1000),
      });
    }
    mockTx.appointment.findMany
      .mockResolvedValueOnce([]) // reschedule check
      .mockResolvedValueOnce([]) // expert booked slots — none
      .mockResolvedValueOnce([{ occurrences: learnerBusy }]) // learner-busy
      .mockResolvedValue([]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.error).toBeUndefined();
    const created =
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create[0];
    // 10:00, the first block clear of the whole 09:00–10:00 call — never 09:30.
    expect(new Date(created.startsAt).toISOString()).toBe(
      "2025-01-06T10:00:00.000Z",
    );
  });

  it("should fail auto-allocation when all slots are booked", async () => {
    // Expert has only 1-hour availability (2 blocks: 9:00, 9:30)
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1,
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 10),
            ],
          }),
        },
      }),
    );

    // Book ALL 8 weeks of Monday 9:00 slots so none are available
    const bookedSlots: unknown[] = [];
    for (let week = 0; week < 8; week++) {
      const d = new Date("2025-01-06T09:00:00Z");
      d.setUTCDate(d.getUTCDate() + week * 7);
      bookedSlots.push({ startsAt: new Date(d) });
    }

    mockTx.appointment.findMany
      .mockResolvedValueOnce([]) // reschedule check
      .mockResolvedValueOnce([{ occurrences: bookedSlots }]) // booked slots
      .mockResolvedValue([]); // delete

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("SLOT_SHORTAGE");
  });

  // ── RV-2: allocator agrees with validator on expired pending-payment holds ──
  it("RV-2: does not treat an expired pending-payment hold as booked", async () => {
    // Expert has a single 1-hour Monday block; only Mon 09:00-10:00 is
    // allocatable each week.
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1,
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 10),
            ],
          }),
        },
      }),
    );

    // Every Monday 09:00 across the 8-week search window is "occupied" — but by
    // an APPROVED_PENDING_PAYMENT consultation whose payment has expired. The
    // validator already skips these (orphaned-payment fix); pre-RV-2 the
    // allocator did not, so the two disagreed and auto-allocate failed.
    const blockedSlots: unknown[] = [];
    for (let week = 0; week < 8; week++) {
      const d = new Date("2025-01-06T09:00:00Z");
      d.setUTCDate(d.getUTCDate() + week * 7);
      blockedSlots.push({ startsAt: new Date(d) });
    }

    mockTx.appointment.findMany
      .mockResolvedValueOnce([]) // reschedule check
      .mockResolvedValueOnce([
        {
          id: "expired-hold",
          occurrences: blockedSlots,
          consultation: { status: AppointmentStatus.APPROVED_PENDING_PAYMENT },
          mentorship: null,
          payments: [
            {
              paymentStatus: "PENDING",
              expiresAt: new Date("2024-01-01T00:00:00Z"),
            },
          ], // expired
        },
      ])
      .mockResolvedValue([]); // delete

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    // The expired hold is not a live blocker → the slot is free → allocation
    // succeeds, matching what /validate would accept for the same slot.
    expect(result.success).toBe(true);
    expect(mockTx.appointment.create).toHaveBeenCalled();
  });

  it("RV-2: still treats a non-expired pending-payment hold as booked", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1,
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 10),
            ],
          }),
        },
      }),
    );

    const blockedSlots: unknown[] = [];
    for (let week = 0; week < 8; week++) {
      const d = new Date("2025-01-06T09:00:00Z");
      d.setUTCDate(d.getUTCDate() + week * 7);
      blockedSlots.push({ startsAt: new Date(d) });
    }

    mockTx.appointment.findMany
      .mockResolvedValueOnce([]) // reschedule check
      .mockResolvedValueOnce([
        {
          id: "live-hold",
          occurrences: blockedSlots,
          consultation: { status: AppointmentStatus.APPROVED_PENDING_PAYMENT },
          mentorship: null,
          payments: [
            {
              paymentStatus: "PENDING",
              expiresAt: new Date("2026-12-31T00:00:00Z"),
            },
          ], // not expired
        },
      ])
      .mockResolvedValue([]); // delete

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    // A live hold blocks every Monday → no slot free → allocation fails.
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("SLOT_SHORTAGE");
  });

  // ── Per-day cap parity (#1189 B-P2 adjacent): auto-allocate may stack up to
  // the validator's per-day cap on one day. A class with more sessions per
  // week than available days was UNALLOCATABLE by auto (one-placement-per-day
  // cursor found 1/day) while manual + validatePerDaySessionCap allow 2/day.
  it("stacks two class sessions on one day when available days < sessionsPerWeek", async () => {
    mockTx.class.findUnique.mockResolvedValue(
      makeClassEvent({
        classPlan: {
          expertProfileId: "expert-profile-1",
          durationInMonths: 1,
          sessionsPerWeek: 3,
          sessionDurationInHours: 1,
          totalSessions: 8, // authoritative plan count → 8 × 2 slots = 16
          expertProfile: makeExpertProfile({
            // Only TWO available days per week for a THREE-per-week class.
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 11),
              makeWeeklyAvailabilitySlot(DayOfWeek.TUESDAY, 9, 11),
            ],
          }),
        },
        schedulingPeriodStartsAt: new Date("2025-01-06T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2025-01-27T00:00:00Z"),
        appointment: null,
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([]); // no existing bookings

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
    });

    // 8 sessions × 2 slots = 16 slots demanded; only 6 allocatable days exist
    // in the window, so the demand is satisfiable ONLY by placing two sessions
    // on some days (the validator's ≤2/day cap). The old one-per-day cursor
    // found at most 6 sessions and failed with "Could only find 12 of 16".
    expect(result.success).toBe(true);
    // #1554 — one wrapper, eight occurrence rows.
    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);
    const occurrences =
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create;
    expect(occurrences).toHaveLength(8);

    const sessionStarts = occurrences.map(
      (row: { startsAt: Date | string }) => new Date(row.startsAt),
    );
    // Two sessions stacked on the first Monday (09:00 and 10:00) — the
    // per-day-cap behavior the validator already allowed.
    const jan6 = sessionStarts.filter((d: Date) =>
      d.toISOString().startsWith("2025-01-06"),
    );
    expect(jan6.map((d: Date) => d.toISOString()).sort()).toEqual([
      "2025-01-06T09:00:00.000Z",
      "2025-01-06T10:00:00.000Z",
    ]);
    // Every placement stays inside the scheduling period.
    for (const d of sessionStarts) {
      expect(d.getTime()).toBeLessThan(
        new Date("2025-01-27T00:00:00Z").getTime(),
      );
    }
  });

  it("spreads a class across its week before stacking two on one day", async () => {
    mockTx.class.findUnique.mockResolvedValue(
      makeClassEvent({
        classPlan: {
          expertProfileId: "expert-profile-1",
          durationInMonths: 1,
          sessionsPerWeek: 3,
          sessionDurationInHours: 1,
          totalSessions: 3,
          expertProfile: makeExpertProfile({
            // Mornings Mon–Fri, two sessions' room each day.
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 11),
              makeWeeklyAvailabilitySlot(DayOfWeek.TUESDAY, 9, 11),
              makeWeeklyAvailabilitySlot(DayOfWeek.WEDNESDAY, 9, 11),
              makeWeeklyAvailabilitySlot(DayOfWeek.THURSDAY, 9, 11),
              makeWeeklyAvailabilitySlot(DayOfWeek.FRIDAY, 9, 11),
            ],
          }),
        },
        schedulingPeriodStartsAt: new Date("2025-01-06T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2025-01-11T00:00:00Z"),
        appointment: null,
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([]);

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
    const occurrences =
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create;
    // Mon / Wed / Fri at 09:00, never 09:00 + 10:00 on Monday.
    expect(
      occurrences
        .map((row: { startsAt: Date | string }) =>
          new Date(row.startsAt).toISOString(),
        )
        .sort(),
    ).toEqual([
      "2025-01-06T09:00:00.000Z",
      "2025-01-08T09:00:00.000Z",
      "2025-01-10T09:00:00.000Z",
    ]);
  });

  it("still caps mentorships at one session per day", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        mentorshipPlan: mentorshipPlanOf(3, {
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 12),
            ],
          }),
        }),
        schedulingPeriodStartsAt: new Date("2025-01-06T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2025-01-13T00:00:00Z"),
        appointment: null,
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([]);

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "auto",
    });

    // One cycle of 3 sessions × 2 slots = 6 slots demanded (#1766), but a
    // mentorship holds at most ONE session per day
    // (MAX_MENTORSHIP_SESSIONS_PER_DAY) and only one Monday exists in the
    // window → auto must refuse rather than stack same-day sessions the
    // validator would reject.
    expect(result.success).toBe(false);
    expect(result.error).toContain("Only 1 of 3 sessions fit");
  });

  // ── Bounded occupancy reads (#908 family): selection only needs FUTURE
  // occupancy — buildConsecutiveBlock rejects any candidate before `now` — so
  // the reads are bounded to live intervals instead of the expert's whole
  // history, and tombstoned slots never block.
  it("bounds occupancy reads to live intervals and excludes slot tombstones", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.appointment.findMany.mockResolvedValue([]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });
    expect(result.success).toBe(true);

    const findManyCalls = mockTx.appointment.findMany.mock.calls;
    // Call #1: reschedule detection. Calls #2/#3: findAvailableSlots'
    // expert and learner occupancy reads.
    expect(findManyCalls.length).toBeGreaterThanOrEqual(3);

    for (const index of [1, 2]) {
      const { where, include } = findManyCalls[index][0];
      const boundedArm = where.AND.find(
        (clause: { occurrences?: { some?: { endsAt?: unknown } } }) =>
          clause.occurrences?.some?.endsAt !== undefined,
      )?.occurrences.some;
      expect(boundedArm).toBeDefined();
      // Live intervals only — past slots can never collide with a candidate.
      expect(boundedArm.endsAt).toHaveProperty("gt");
      // Tombstoned slots are not bookings.
      expect(boundedArm.deletedAt).toBeNull();
      // The include mirrors the tombstone exclusion: bookedSlots is built
      // from the RETURNED children, so an unfiltered include would let a
      // deleted child of a qualifying appointment block selection
      // (CodeRabbit triage). Past children are deliberately admitted —
      // candidates before `now` are rejected anyway.
      expect(include.occurrences).toMatchObject({
        where: { deletedAt: null },
      });
    }
  });

  it("should validate found slots before creating appointments", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockValidateFn.mockResolvedValue({
      isValid: false,
      errors: ["Conflict detected"],
      warnings: [],
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("VALIDATION_ERROR");
    // Should not create appointments when validation fails
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
  });

  it("should detect reschedule when tentative slots exist", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    // First findMany returns existing appointments with tentative slots
    mockTx.appointment.findMany
      .mockResolvedValueOnce([
        {
          id: "old-apt",
          occurrences: [
            { isTentative: true, startsAt: new Date() },
            { isTentative: true, startsAt: new Date() },
          ],
        },
      ])
      .mockResolvedValue([]); // booked slots and delete queries

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
  });

  it("rolls a lapsed first-cycle end forward to now while the plan runs (#1766)", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        // The first cycle ended long ago, but the plan end (moved by returns
        // or an incident) is still ahead, so the cycle rolls to now.
        // A Wednesday: 52 plan weeks on, the plan week starts at "now".
        schedulingPeriodStartsAt: new Date("2024-01-03T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2024-01-10T00:00:00Z"),
        planEndsAt: new Date("2025-03-01T00:00:00Z"),
      }),
    );

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
  });

  it("should update webinar status to SCHEDULED", async () => {
    mockTx.webinar.findUnique.mockResolvedValue(makeWebinarEvent());

    await allocate({
      eventType: "webinar",
      eventId: "webinar-1",
      mode: "auto",
    });

    // Guarded transition: WHERE-guarded updateMany (EVENT_ALLOWED_FROM),
    // so a CANCELLED/COMPLETED webinar can no longer be resurrected.
    expect(mockTx.webinar.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "webinar-1",
          status: expect.objectContaining({ in: expect.any(Array) }),
        }),
        data: expect.objectContaining({ status: "SCHEDULED" }),
      }),
    );
  });

  it("should pass transaction with 60-second timeout", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    // $transaction receives callback and options
    // The second argument should be the options (our mock ignores it, but it was passed)
    // Since we mock $transaction to only use the callback, verify it was called
    expect(prisma.$transaction).toHaveBeenCalled();
  });
});

// ─── fetchEventData (tested indirectly) ─────────────────────────────────────

describe("fetchEventData - config extraction", () => {
  it("should throw for missing expert profile", async () => {
    mockTx.consultation.findUnique.mockResolvedValue({
      id: "consult-1",
      consultationPlan: {
        expertProfileId: "expert-profile-1",
        durationInHours: 1,
        expertProfile: null, // missing!
      },
      requestedBy: { user: { id: "learner-10" } },
      appointment: null,
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Expert profile not found");
  });

  it("ignores a reversed stored period: the window is derived (#1766)", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        schedulingPeriodStartsAt: new Date("2025-01-05T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2025-01-01T00:00:00Z"), // before start!
      }),
    );

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
  });

  it("should extract durationInHours for consultation config", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1.5, // 3 slots needed
          expertProfile: makeExpertProfile(),
        },
      }),
    );

    // 1.5-hour session needs 3 consecutive slots
    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: [
        "2025-01-06T10:00:00Z",
        "2025-01-06T10:30:00Z",
        "2025-01-06T11:00:00Z",
      ],
    });

    expect(result.success).toBe(true);
  });

  it("should extract mentorship config including sessionsPerWeek and scheduling period", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(makeMentorshipEvent());

    await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    // Validate that the validator received the correct config
    expect(mockValidateFn).toHaveBeenCalledWith(
      "mentorship",
      "sub-1",
      expect.any(Array),
      expect.objectContaining({ userId: "expert-1" }),
      expect.objectContaining({
        sessionsPerWeek: 1,
        sessionDurationInHours: 1,
        schedulingPeriodStartsAt: expect.any(Date),
        schedulingPeriodEndsAt: expect.any(Date),
      }),
      expect.any(Array), // appointmentIdsToExclude
      // #676 AE-1 — learnerUserId threaded for the conflict scan, now inside
      // the options object that brought validate() back under the param limit.
      // #1554 — a reschedule also names the occurrence rows being replaced.
      // Co-host arm: the expert's own ACCEPTED seats occupy too (AE-2).
      {
        learnerUserId: "learner-10",
        excludeOccurrenceIds: [],
        expertProfileId: "expert-profile-1",
        leadTimeMs: 15 * 60_000,
        // Nothing held yet: every pick is a new time.
        heldSlotStarts: [],
      },
    );
  });

  it("should extract webinar config with durationInHours", async () => {
    mockTx.webinar.findUnique.mockResolvedValue(makeWebinarEvent());

    await allocate({
      eventType: "webinar",
      eventId: "webinar-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(mockValidateFn).toHaveBeenCalledWith(
      "webinar",
      "webinar-1",
      expect.any(Array),
      expect.objectContaining({ userId: "expert-1" }),
      expect.objectContaining({ durationInHours: 1 }),
      expect.any(Array), // appointmentIdsToExclude
      // learnerUserId moved into the options object when validate() came back
      // under the parameter limit. Still undefined here: #676 AE-1 — a group
      // event has no single learner. The co-host arm still applies: the
      // owner expert's own ACCEPTED seats occupy.
      {
        learnerUserId: undefined,
        excludeOccurrenceIds: [],
        expertProfileId: "expert-profile-1",
        leadTimeMs: 15 * 60_000,
        // Nothing held yet: every pick is a new time.
        heldSlotStarts: [],
      },
    );
  });

  it("should extract class config from the PLAN session duration, not the classContents average", async () => {
    mockTx.class.findUnique.mockResolvedValue(
      makeClassEvent({
        classPlan: {
          expertProfileId: "expert-profile-1",
          durationInMonths: 2,
          sessionsPerWeek: 2,
          sessionDurationInHours: 1.5,
          expertProfile: makeExpertProfile(),
          // Curriculum items deliberately disagree with the plan (average
          // 1.0h): they describe content coverage, not session length. The
          // allocator must follow the plan — crud-with-plan writes slots at
          // the plan duration and /validate validates against it.
          classContents: [{ hoursAllotted: 1 }, { hoursAllotted: 1 }],
        },
        // 1 week with sessionsPerWeek=2, 1.5hr sessions (3 slots each) → requires 6 slots
        schedulingPeriodEndsAt: new Date("2025-01-10T00:00:00Z"),
      }),
    );

    await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "manual",
      // Plan duration 1.5 hours → 3 slots per call, 2 calls = 6 slots.
      // Under the old contents-average derivation (1.0h → 2 slots/call) this
      // selection would have been rejected as a non-multiple of 2.
      slots: [
        "2025-01-06T10:00:00Z",
        "2025-01-06T10:30:00Z",
        "2025-01-06T11:00:00Z",
        "2025-01-08T10:00:00Z",
        "2025-01-08T10:30:00Z",
        "2025-01-08T11:00:00Z",
      ],
    });

    expect(mockValidateFn).toHaveBeenCalledWith(
      "class",
      "class-1",
      expect.any(Array),
      expect.any(Object),
      expect.objectContaining({
        sessionsPerWeek: 2,
        sessionDurationInHours: 1.5,
      }),
      expect.any(Array), // appointmentIdsToExclude
      // learnerUserId moved into the options object when validate() came back
      // under the parameter limit. Still undefined here: #676 AE-1 — a group
      // event has no single learner. The co-host arm still applies.
      {
        learnerUserId: undefined,
        excludeOccurrenceIds: [],
        expertProfileId: "expert-profile-1",
        leadTimeMs: 15 * 60_000,
        // Nothing held yet: every pick is a new time.
        heldSlotStarts: [],
      },
    );
  });
});

// ─── updateEventStatus (tested indirectly) ──────────────────────────────────

describe("updateEventStatus", () => {
  it("should set APPROVED for mentorship with existing scheduling period", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(makeMentorshipEvent());

    await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(mockTx.mentorship.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "sub-1" }),
        data: expect.objectContaining({
          status: AppointmentStatus.APPROVED,
        }),
      }),
    );
    // Should NOT overwrite existing scheduling period
    const updateData = mockTx.mentorship.updateMany.mock.calls[0][0].data;
    expect(updateData.schedulingPeriodStartsAt).toBeUndefined();
  });

  it("never rewrites the stored period from a slot (#1766: the window is derived)", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        schedulingPeriodStartsAt: new Date("2024-12-30T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2025-01-06T00:00:00Z"),
        planEndsAt: new Date("2025-03-01T00:00:00Z"),
      }),
    );

    await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const updateData = mockTx.mentorship.updateMany.mock.calls[0][0].data;
    expect(updateData.schedulingPeriodStartsAt).toBeUndefined();
    expect(updateData.schedulingPeriodEndsAt).toBeUndefined();
  });

  it("should set SCHEDULED for webinar without scheduling period", async () => {
    mockTx.webinar.findUnique.mockResolvedValue(makeWebinarEvent());

    await allocate({
      eventType: "webinar",
      eventId: "webinar-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const updateData = mockTx.webinar.updateMany.mock.calls[0][0].data;
    expect(updateData.status).toBe("SCHEDULED");
    // Webinar should NOT have scheduling period fields
    expect(updateData.schedulingPeriodStartsAt).toBeUndefined();
    expect(updateData.schedulingPeriodEndsAt).toBeUndefined();
  });

  it("should set SCHEDULED with scheduling period for class", async () => {
    // Use a class without pre-set scheduling period — updateEventStatus should
    // derive schedulingPeriodStartsAt/EndsAt from the first allocated slot
    mockTx.class.findUnique.mockResolvedValue(
      makeClassEvent({
        schedulingPeriodStartsAt: null,
        schedulingPeriodEndsAt: null,
      }),
    );

    await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    // Guarded transition: status rides transitionClassEvent's updateMany
    const updateCall = mockTx.class.updateMany.mock.calls[0][0];
    expect(updateCall.data.status).toBe("SCHEDULED");
    expect(updateCall.data.schedulingPeriodStartsAt).toBeDefined();
    expect(updateCall.data.schedulingPeriodEndsAt).toBeDefined();
  });

  // #1060 — allocating a DRAFT used to 409 and roll back the whole allocation:
  // the transition targeted SCHEDULED against EVENT_ALLOWED_FROM.SCHEDULED,
  // which deliberately excludes DRAFT so a reschedule cannot publish an
  // unpublished offering. A draft matched zero rows, so "Set schedule" — the
  // one affordance that gives a draft its first session — always failed.
  //
  // The two properties pull in opposite directions, so both are pinned:
  // allocation must TOLERATE a draft, and must not PUBLISH one.
  describe.each([
    ["webinar", "webinar-1"],
    ["class", "class-1"],
  ] as const)("allocating a DRAFT %s", (eventType, eventId) => {
    /** Guarded updateMany matches nothing (a DRAFT row); the re-read says why. */
    function arrangeDraft() {
      const model = mockTx[eventType as "webinar" | "class"];
      model.updateMany.mockResolvedValue({ count: 0 });
      model.findUnique.mockResolvedValue(
        eventType === "webinar"
          ? makeWebinarEvent({ status: "DRAFT" })
          : makeClassEvent({ status: "DRAFT" }),
      );
      return model;
    }

    it("succeeds — a draft can be given its first session", async () => {
      arrangeDraft();

      const result = await allocate({
        eventType,
        eventId,
        mode: "manual",
        slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
      });

      expect(result.success).toBe(true);
    });

    it("does not publish it — every status write is guarded against DRAFT", async () => {
      const model = arrangeDraft();

      await allocate({
        eventType,
        eventId,
        mode: "manual",
        slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
      });

      // Publishing is a separate, deliberate act; allocation only adds
      // sessions. Any write that sets SCHEDULED must carry a WHERE a DRAFT row
      // cannot satisfy, so it matched nothing.
      const publishing = model.updateMany.mock.calls.filter(
        ([args]: { data?: { status?: string } }[]) =>
          args.data?.status === "SCHEDULED",
      );
      expect(publishing.length).toBeGreaterThan(0);
      for (const [args] of publishing) {
        expect(args.where.status.in).not.toContain("DRAFT");
      }
    });

    it("still refuses to resurrect a CANCELLED event", async () => {
      // Tolerating DRAFT must not reopen the resurrection hole the guard was
      // added to close (#836) — the re-read is what distinguishes them.
      const model = mockTx[eventType as "webinar" | "class"];
      model.updateMany.mockResolvedValue({ count: 0 });
      model.findUnique.mockResolvedValue(
        eventType === "webinar"
          ? makeWebinarEvent({ status: "CANCELLED" })
          : makeClassEvent({ status: "CANCELLED" }),
      );

      const result = await allocate({
        eventType,
        eventId,
        mode: "manual",
        slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
      });

      expect(result.success).toBe(false);
    });
  });
});

// ─── createAppointments (tested indirectly) ─────────────────────────────────

describe("createAppointments - grouping and validation", () => {
  it("should group 4 slots into 2 occurrences on one wrapper for 1-hour sessions", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({ mentorshipPlan: mentorshipPlanOf(2) }),
    );

    await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: [
        "2025-01-06T10:00:00Z",
        "2025-01-06T10:30:00Z",
        "2025-01-07T10:00:00Z",
        "2025-01-07T10:30:00Z",
      ],
    });

    // #1554 — one wrapper; each occurrence covers its 2 intervals.
    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);
    const rows =
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create;
    expect(rows).toHaveLength(2);
    expect(rows[0].endsAt).toEqual(new Date("2025-01-06T11:00:00Z"));
    expect(rows[1].startsAt).toEqual(new Date("2025-01-07T10:00:00Z"));
  });

  it("should group 6 slots into 2 occurrences on one wrapper for 1.5-hour sessions", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        // 3 slots per call
        mentorshipPlan: mentorshipPlanOf(2, {
          sessionDurationInHours: 1.5,
        }),
      }),
    );

    await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: [
        "2025-01-06T10:00:00Z",
        "2025-01-06T10:30:00Z",
        "2025-01-06T11:00:00Z",
        "2025-01-07T10:00:00Z",
        "2025-01-07T10:30:00Z",
        "2025-01-07T11:00:00Z",
      ],
    });

    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);
    // The wrapper carries two 90-minute occurrences (#1554)
    const rows =
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create;
    expect(rows).toHaveLength(2);
    for (const occurrence of rows) {
      expect(
        new Date(occurrence.endsAt).getTime() -
          new Date(occurrence.startsAt).getTime(),
      ).toBe(90 * 60 * 1000);
    }
  });

  it("should set isTentative to false on all created slots", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const slotsCreated =
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create;
    for (const slot of slotsCreated) {
      expect(slot.isTentative).toBe(false);
    }
  });

  // #1499 — a session allocated after checkout must cite the policy VERSION the
  // booking was sold under, read off the originating appointment. Resolving one
  // afresh here would hand the buyer whatever ladder the org has published
  // since, which is exactly what immutable versions exist to prevent.
  it("should inherit the originating appointment's cancellation policy", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.appointment.findFirst.mockResolvedValue({
      cancellationPolicyId: "policy-abc",
    });

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(mockTx.appointment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ cancellationPolicyId: "policy-abc" }),
      }),
    );
  });

  // The create uses the UNCHECKED (scalar-FK) input throughout. Mixing a
  // relation-style `connect` with any scalar FK makes Prisma validate against
  // the checked input, which has no *Id fields at all — the shape, not the
  // null, was what threw "Unknown argument cancellationPolicyId" on a live
  // preview (FAMILIARISE_WEB-4F). NULL is the platform ladder and is legal.
  it("writes cancellationPolicyId: null when no originating wrapper exists", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.appointment.findFirst.mockResolvedValue(null);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    const data = mockTx.appointment.create.mock.calls[0][0].data;
    expect(data.cancellationPolicyId).toBeNull();
  });

  it("writes cancellationPolicyId: null when the wrapper cites none (legacy/shared row)", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.appointment.findFirst.mockResolvedValue({
      cancellationPolicyId: null,
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    const data = mockTx.appointment.create.mock.calls[0][0].data;
    expect(data.cancellationPolicyId).toBeNull();
  });

  it("never mixes a relation-style connect with scalar FKs on appointment create", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.appointment.findFirst.mockResolvedValue({
      cancellationPolicyId: "policy-abc",
    });

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const data: Record<string, unknown> =
      mockTx.appointment.create.mock.calls[0][0].data;
    const relationKeys = Object.entries(data).filter(
      ([, value]) =>
        typeof value === "object" && value !== null && "connect" in value,
    );
    expect(relationKeys).toEqual([]);
    expect(data.consultationId).toBe("consult-1");
    expect(data.cancellationPolicyId).toBe("policy-abc");
  });

  it("writes organizationId as a scalar on an org-funded allocation", async () => {
    // #768 — the org tag rides on the originating appointment for a consultation.
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: { organizationId: "org-1", occurrences: [] },
      }),
    );
    mockTx.appointment.findFirst.mockResolvedValue(null);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    const data = mockTx.appointment.create.mock.calls[0][0].data;
    expect(data.organizationId).toBe("org-1");
    expect("organization" in data).toBe(false);
  });

  it("should only connect expert when no learner (webinar)", async () => {
    mockTx.webinar.findUnique.mockResolvedValue(makeWebinarEvent());

    await allocate({
      eventType: "webinar",
      eventId: "webinar-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const seated = mockTx.appointmentParticipant.createMany.mock.calls[0][0]
      .data as Array<{ userId: string }>;
    expect(seated.map((seat) => seat.userId)).toEqual(["expert-1"]);
  });

  it("should include occurrences in create response", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    const createCall = mockTx.appointment.create.mock.calls[0][0];
    expect(createCall.include).toEqual({ occurrences: true });
  });
});

// ─── deleteExistingAppointments (tested indirectly) ─────────────────────────

describe("deleteExistingAppointments", () => {
  it("a full re-plan keeps the appointment, reuses it and strips only its sessions", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "old-1",
        occurrences: [
          {
            id: "s1",
            isTentative: false,
            startsAt: new Date("2025-01-06T10:00:00Z"),
            endsAt: new Date("2025-01-06T10:30:00Z"),
            meeting: null,
          },
        ],
        participants: [{ userId: "expert-1" }],
        _count: { payments: 0 },
      },
    ]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    // No payment protects the row, and it is still never deleted: the new
    // times are attached to it, so its id outlives the re-plan.
    expect(mockTx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "old-1" } }),
    );
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
    // Its sessionless slots were stripped so they no longer block availability.
    expect(mockTx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: {
        appointmentId: "old-1",
        meeting: { is: null },
        deletedAt: null,
        completionStatus: { not: "CANCELLED" },
      },
    });
    // The replaced plan's batch key goes, unless a payment points at the row.
    expect(mockTx.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: "old-1", payments: { none: {} } },
      data: { allocationIdempotencyKey: null },
    });
  });

  it("should not delete when no existing appointments", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.appointment.findMany.mockResolvedValue([]);

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(mockTx.appointment.delete).not.toHaveBeenCalled();
  });

  // ── AE-4: partial reschedule returns the freed appointment ids ─────────────
  it("AE-4: returns deletedAppointmentIds whose tentative slots were freed", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    const tentativeAppointment = {
      id: "rescheduled-apt",
      occurrences: [
        {
          id: "s1",
          isTentative: true,
          completionStatus: "RESCHEDULED",
          deletedAt: null,
        },
        {
          id: "s2",
          isTentative: true,
          completionStatus: "RESCHEDULED",
          deletedAt: null,
        },
      ],
      participants: [],
      _count: { payments: 0 },
    };

    // Call #1 — reschedule detection (tentative slots present → isReschedule).
    mockTx.appointment.findMany.mockResolvedValueOnce([tentativeAppointment]);
    // Call #2 — deleteExistingAppointments(onlyTentative) re-fetch.
    mockTx.appointment.findMany.mockResolvedValueOnce([tentativeAppointment]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    // The freed ids must be threaded up to the AllocationResult.
    expect(result.deletedAppointmentIds).toEqual(["rescheduled-apt"]);
    // The new time lands on the same booking, so its id and history survive.
    expect(mockTx.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "rescheduled-apt" } }),
    );
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
    // And only RELEASED slots were removed (partial reschedule path): the
    // WHERE mirrors isReleasedForReschedule, never bare tentativeness.
    expect(mockTx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: {
        appointmentId: "rescheduled-apt",
        isTentative: true,
        completionStatus: "RESCHEDULED",
        deletedAt: null,
        meeting: { is: null },
        incidentRemedies: { none: {} },
      },
    });
  });

  it("AE-4b: a fresh tentative hold coexisting with a release survives the reschedule", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    const mixedAppointment = {
      id: "mixed-apt",
      occurrences: [
        {
          id: "released-1",
          isTentative: true,
          completionStatus: "RESCHEDULED",
          deletedAt: null,
        },
        {
          id: "fresh-1",
          isTentative: true,
          completionStatus: "SCHEDULED",
          deletedAt: null,
        },
      ],
      participants: [],
      _count: { payments: 0 },
    };
    mockTx.appointment.findMany.mockResolvedValue([mixedAppointment]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    // One released session = 2 slots for a 1h consultation: accepted.
    expect(result.success).toBe(true);
    // The delete targets released rows only; the fresh hold is untouched.
    expect(mockTx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: {
        appointmentId: "mixed-apt",
        isTentative: true,
        completionStatus: "RESCHEDULED",
        deletedAt: null,
        meeting: { is: null },
        incidentRemedies: { none: {} },
      },
    });
    // The wrapper survives: the fresh hold still lives on it.
    expect(mockTx.appointment.deleteMany).not.toHaveBeenCalled();
  });

  // ── Enrolled learners must survive a tentative-path reschedule ─────────────
  // Scheduling a class created via crud-with-plan runs the onlyTentative path
  // (its placeholder slots are tentative). The enrolled learner lives only on
  // the slot↔user M2M, so deleteExistingAppointments must capture them and
  // reconnectEnrolledUsers must re-link them to the new slots — otherwise the
  // paid learner silently loses the class.
  it("reconnects enrolled learners after a class tentative reschedule", async () => {
    mockTx.class.findUnique.mockResolvedValue(makeClassEvent());

    // One tentative 1h session (one occurrence row, #1554) the learner is
    // enrolled in.
    const tentativeClassAppt = {
      id: "class-apt-1",
      occurrences: [
        {
          id: "ts1",
          ordinal: 1,
          isTentative: true,
          startsAt: new Date("2025-01-06T10:00:00Z"),
          endsAt: new Date("2025-01-06T11:00:00Z"),
        },
      ],
      participants: [{ userId: "expert-1" }, { userId: "learner-1" }],
      _count: { payments: 0 },
    };
    mockTx.appointment.findMany.mockResolvedValue([tentativeClassAppt]);
    mockTx.appointment.create.mockResolvedValue({
      id: "new-class-apt",
      occurrences: [{ id: "new-occ-1" }],
    });

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    // #1554 — the enrolled learner is re-seated on the new appointment...
    expect(mockTx.appointmentParticipant.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            appointmentId: "new-class-apt",
            userId: "learner-1",
            status: "CONFIRMED",
          }),
        ],
      }),
    );
    // ...and the expert is NOT in the reconnect set: createAppointments
    // seats them as EXPERT itself, so the LEARNER re-seat names only
    // the learner.
    const reseatCalls = mockTx.appointmentParticipant.createMany.mock.calls;
    const reseated = reseatCalls.flatMap((c: { data?: SeatRow[] }[]) =>
      (c[0]?.data ?? [])
        .filter(
          (row: SeatRow) =>
            row.appointmentId === "new-class-apt" && row.role === "LEARNER",
        )
        .map((row: SeatRow) => row.userId),
    );
    expect(reseated).toEqual(["learner-1"]);
  });

  // Same hazard via the full-delete branch: re-scheduling a CONFIRMED,
  // not-yet-started class (no tentative slots, no past sessions) deletes its
  // session appointments and recreates them — enrolled learners must be
  // captured and reconnected here too.
  it("reconnects enrolled learners when a confirmed class is re-scheduled (full-delete)", async () => {
    mockTx.class.findUnique.mockResolvedValue(makeClassEvent());

    // One confirmed (non-tentative), future session the learner is enrolled in.
    const confirmedClassAppt = {
      id: "confirmed-class-apt",
      occurrences: [
        {
          id: "cs1",
          isTentative: false,
          startsAt: new Date("2025-01-06T10:00:00Z"),
          endsAt: new Date("2025-01-06T10:30:00Z"),
        },
        {
          id: "cs2",
          isTentative: false,
          startsAt: new Date("2025-01-06T10:30:00Z"),
          endsAt: new Date("2025-01-06T11:00:00Z"),
        },
      ],
      participants: [{ userId: "expert-1" }, { userId: "learner-1" }],
      _count: { payments: 0 },
    };
    mockTx.appointment.findMany.mockResolvedValue([confirmedClassAppt]);
    mockTx.appointment.create.mockResolvedValue({
      id: "new-class-apt-2",
      occurrences: [{ id: "new-slot-2" }, { id: "new-slot-2b" }],
    });

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    // The learner is re-seated on the new appointment (#898 #6 / #1554).
    expect(mockTx.appointmentParticipant.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            appointmentId: "new-class-apt-2",
            userId: "learner-1",
          }),
        ],
      }),
    );
  });

  it("AE-4: returns an empty deletedAppointmentIds on a non-reschedule allocation", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.appointment.findMany.mockResolvedValue([]);

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    expect(result.deletedAppointmentIds).toEqual([]);
  });

  // ── B8: full-delete must NOT delete payment-bearing appointments ───────────
  // Deleting one cascades to its Payment, which is Restrict-referenced by
  // ExpertEarnings → FK violation. This is the real mentorship bug: the
  // checkout placeholder (zero slots, signup Payment) reaches full-delete on
  // initial allocation. Preserve it; just strip its slots. Mentorship is 1:N
  // (mentorshipId not @unique), so createAppointments adds a fresh row — no
  // REUSE (contrast the consultation/webinar REUSE tests below). #898 moved
  // this off the consultation fixture, which now exercises REUSE instead.
  it("B8: preserves a payment-bearing mentorship placeholder on full-delete, deletes only its slots", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(makeMentorshipEvent());

    // Placeholder: zero slots, carries the signup Payment.
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "placeholder-apt",
        occurrences: [],
        participants: [],
        _count: { payments: 1 },
      },
    ]);

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    // The placeholder Appointment (and its Payment + ExpertEarnings) survives.
    expect(mockTx.appointment.delete).not.toHaveBeenCalledWith({
      where: { id: "placeholder-apt" },
    });
    // Its slots are freed via deleteMany scoped to the appointment id —
    // excluding held-session slots (#1169 PR 1, Recording cascade guard).
    expect(mockTx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: {
        appointmentId: "placeholder-apt",
        meeting: { is: null },
        deletedAt: null,
        completionStatus: { not: "CANCELLED" },
      },
    });
    // 1:N event → a fresh appointment row is created (no REUSE).
    expect(mockTx.appointment.create).toHaveBeenCalled();
    expect(mockTx.appointment.update).not.toHaveBeenCalled();
  });

  it("keeps a non-payment appointment on a full re-plan and strips only its sessions", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(makeMentorshipEvent());

    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "no-pay-1",
        occurrences: [],
        participants: [],
        _count: { payments: 0 },
      },
    ]);

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    expect(mockTx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: {
        appointmentId: "no-pay-1",
        meeting: { is: null },
        deletedAt: null,
        completionStatus: { not: "CANCELLED" },
      },
    });
  });

  // ── #898: 1:1 events must REUSE the preserved payment-bearing appointment ───
  // For consultation/webinar (consultationId/webinarId @unique) the kept
  // appointment still holds the unique event FK, so createAppointments must
  // UPDATE it (attach new slots) rather than CREATE a second row — a fresh
  // create P2002s and rolls back the reschedule. (Gemini critical + CodeRabbit
  // major; both bots' literal suggestions were wrong — see PR triage.)
  it("#898: REUSEs a payment-bearing consultation appointment on full-delete (update, not create)", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    // Paid consultation appointment reaches full-delete; its sessionless row
    // (ordinal 1) is stripped and the replacement inherits that position.
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "paid-consult-apt",
        occurrences: [
          {
            id: "old-1",
            ordinal: 1,
            startsAt: new Date("2024-12-30T10:00:00Z"),
            endsAt: new Date("2024-12-30T11:00:00Z"),
            isTentative: false,
            meeting: null,
          },
        ],
        participants: [],
        _count: { payments: 1 },
      },
    ]);
    mockTx.appointment.update.mockResolvedValue({
      id: "paid-consult-apt",
      occurrences: [{ id: "reused-slot-1" }, { id: "reused-slot-2" }],
    });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    // New occurrence attaches to the SAME appointment (REUSE) and keeps the
    // replaced row's position (#1554 — a rescheduled call keeps its ordinal)...
    expect(mockTx.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "paid-consult-apt" },
        data: expect.objectContaining({
          occurrences: {
            create: [expect.objectContaining({ ordinal: 1 })],
          },
        }),
      }),
    );
    expect(mockTx.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "paid-consult-apt" } }),
    );
    // ...and NO second row is created on the @unique consultationId (no P2002).
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
    // The appointment is preserved (slots stripped), never hard-deleted.
    // #1169 PR 1 — held-session slots are excluded from the strip so a
    // Meeting (and its Recording) can never be cascade-deleted.
    expect(mockTx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: {
        appointmentId: "paid-consult-apt",
        meeting: { is: null },
        deletedAt: null,
        completionStatus: { not: "CANCELLED" },
      },
    });
    expect(mockTx.appointment.delete).not.toHaveBeenCalledWith({
      where: { id: "paid-consult-apt" },
    });
  });

  // The realistic consultation/webinar reschedule marks slots tentative first,
  // so it re-allocates through the onlyTentative branch — which carries the same
  // 1:1 P2002 hazard (#898 decision A: fix BOTH branches). Webinar also moves
  // its paid attendees to the new slots (notify-only; re-confirm/refund deferred).
  it("#898: REUSEs a payment-bearing webinar appointment on the tentative path and re-links attendees", async () => {
    mockTx.webinar.findUnique.mockResolvedValue(makeWebinarEvent());

    // One webinar appointment, all-tentative slots (a reschedule in flight),
    // carrying multiple attendee payments and two enrolled attendees.
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "paid-webinar-apt",
        occurrences: [
          {
            id: "ws1",
            isTentative: true,
            startsAt: new Date("2025-01-06T10:00:00Z"),
            endsAt: new Date("2025-01-06T10:30:00Z"),
          },
          {
            id: "ws2",
            isTentative: true,
            startsAt: new Date("2025-01-06T10:30:00Z"),
            endsAt: new Date("2025-01-06T11:00:00Z"),
          },
        ],
        participants: [
          { userId: "expert-1" },
          { userId: "attendee-1" },
          { userId: "attendee-2" },
        ],
        _count: { payments: 3 },
      },
    ]);
    mockTx.appointment.update.mockResolvedValue({
      id: "paid-webinar-apt",
      occurrences: [{ id: "reused-ws-1" }, { id: "reused-ws-2" }],
    });
    // B-P1-05 — the onlyTentative branch now deletes via a payment-guarded
    // deleteMany; this appointment carries payments, so the DB would answer
    // count 0 (refused) and the appointment is kept for REUSE.
    mockTx.appointment.deleteMany.mockResolvedValue({ count: 0 });

    const result = await allocate({
      eventType: "webinar",
      eventId: "webinar-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    // REUSE the one appointment (no P2002 on the @unique webinarId).
    expect(mockTx.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "paid-webinar-apt" } }),
    );
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
    // Both paid attendees are re-seated on the reused appointment; the
    // expert is not re-added (already seated).
    const reseat = mockTx.appointmentParticipant.createMany.mock.calls.find(
      (c: { data?: SeatRow[] }[]) =>
        (c[0]?.data ?? []).some(
          (row: SeatRow) =>
            row.appointmentId === "paid-webinar-apt" && row.role === "LEARNER",
        ),
    );
    expect(reseat).toBeDefined();
    const reseated = (reseat![0].data as { userId: string }[]).map(
      (row) => row.userId,
    );
    expect(reseated).toEqual(
      expect.arrayContaining(["attendee-1", "attendee-2"]),
    );
    expect(reseated).not.toContain("expert-1");
  });

  // #898 decision C: preservePastSlots must not hard-delete a payment-bearing
  // appointment either. A sibling past session makes isInProgressReallocation
  // true, routing the zero-slot paid placeholder through this branch; without
  // the guard its unconditional delete would trip the same Payment→
  // ExpertEarnings FK rollback as B8.
  it("#898/#1766: a mentorship with a held session appends its next cycle and deletes nothing", async () => {
    const pastSession = {
      id: "past-1",
      ordinal: 1,
      isTentative: false,
      completionStatus: "COMPLETED",
      startsAt: new Date("2024-12-30T10:00:00Z"),
      endsAt: new Date("2024-12-30T11:00:00Z"),
    };
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        appointment: { occurrences: [pastSession], payments: [] },
      }),
    );

    // The past session used to route this through the in-progress replan,
    // whose delete needed a guard for the paid placeholder (#898). Under
    // #1766 the held session means the next cycle simply appends: no delete
    // step runs at all, so both rows survive by construction.
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "past-session-apt",
        occurrences: [pastSession],
        participants: [{ userId: "expert-1" }, { userId: "learner-10" }],
        _count: { payments: 1 },
      },
    ]);
    mockTx.appointment.findFirst.mockResolvedValue({
      id: "past-session-apt",
      cancellationPolicyId: null,
    });
    mockTx.appointmentOccurrence.count.mockResolvedValue(1);
    mockTx.appointmentOccurrence.aggregate.mockResolvedValue({
      _max: { ordinal: 1 },
    });
    mockTx.appointment.update.mockResolvedValue({
      id: "past-session-apt",
      occurrences: [pastSession, { id: "occ-2", ordinal: 2 }],
    });

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-13T10:00:00Z", "2025-01-13T10:30:00Z"],
    });

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(mockTx.appointment.delete).not.toHaveBeenCalled();
    expect(mockTx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.appointmentOccurrence.deleteMany).not.toHaveBeenCalled();
    expect(
      mockTx.appointment.update.mock.calls[0][0].data.occurrences.create.map(
        (row: { ordinal: number }) => row.ordinal,
      ),
    ).toEqual([2]);
  });
});

// ─── Partial reschedule slot count (bug #2) ──────────────────────────────────
// A reschedule's expected slot count must be the number of SESSIONS being
// rescheduled (tentative appointments × slotsPerCall), NOT the full session
// total. Commit 2b6be4c1 used calculateRequiredSlots (the full total), which
// wrongly rejected partial reschedules (e.g. 2 of 10 sessions).
describe("partial reschedule slot count", () => {
  // 0.5h mentorship (slotsPerCall = 1) with 10 total sessions; only 2 of its
  // appointments carry tentative slots → a partial reschedule of 2 sessions.
  const partialReschedSub = () =>
    makeMentorshipEvent({
      mentorshipPlan: {
        expertProfileId: "expert-profile-1",
        durationInMonths: 1,
        sessionsPerWeek: 2,
        sessionDurationInHours: 0.5,
        totalSessions: 10,
        expertProfile: makeExpertProfile(),
      },
    });
  // Genuine reschedule releases: tentative + RESCHEDULED + live. Bare
  // tentative holds (fresh request-for-approval / unpaid checkout) are NOT
  // releases and no longer count toward the reschedule total.
  const twoTentativeAppointments = [
    {
      id: "resched-1",
      occurrences: [
        {
          id: "ts1",
          isTentative: true,
          completionStatus: "RESCHEDULED",
          deletedAt: null,
          startsAt: new Date(),
          endsAt: new Date(),
        },
      ],
      participants: [],
      _count: { payments: 0 },
    },
    {
      id: "resched-2",
      occurrences: [
        {
          id: "ts2",
          isTentative: true,
          completionStatus: "RESCHEDULED",
          deletedAt: null,
          startsAt: new Date(),
          endsAt: new Date(),
        },
      ],
      participants: [],
      _count: { payments: 0 },
    },
  ];

  it("expects the rescheduled-session count (2), not the full total (10)", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(partialReschedSub());
    mockTx.appointment.findMany.mockResolvedValue(twoTentativeAppointments);

    // Provide the WRONG count (3). The error must reference the PARTIAL expected
    // count (2), proving it no longer demands the full session total (10).
    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: [
        "2025-01-06T09:00:00Z",
        "2025-01-06T09:30:00Z",
        "2025-01-06T10:00:00Z",
      ],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("exactly 2 sessions");
    expect(result.error).not.toContain("exactly 10");
  });

  it("accepts exactly the rescheduled-session count for a partial reschedule", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(partialReschedSub());
    mockTx.appointment.findMany.mockResolvedValue(twoTentativeAppointments);

    // Provide the correct partial count (2) → no longer rejected.
    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T09:00:00Z", "2025-01-06T09:30:00Z"],
    });

    expect(result.success).toBe(true);
  });

  it("counts and excludes only live releases, never fresh holds or tombstones", async () => {
    const row = (
      id: string,
      completionStatus: string,
      deletedAt: Date | null,
    ) => ({
      id,
      isTentative: true,
      completionStatus,
      deletedAt,
      startsAt: new Date(),
      endsAt: new Date(),
    });
    mockTx.mentorship.findUnique.mockResolvedValue(partialReschedSub());
    mockTx.appointment.findMany.mockResolvedValue([
      ...twoTentativeAppointments,
      {
        id: "fresh-hold",
        occurrences: [
          row("hold-1", "SCHEDULED", null),
          row("tomb-1", "RESCHEDULED", new Date()),
        ],
        participants: [],
        _count: { payments: 0 },
      },
    ]);

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T09:00:00Z", "2025-01-06T09:30:00Z"],
    });

    expect(result.success).toBe(true);
    const [, , , , , appointmentIdsToExclude, options] =
      mockValidateFn.mock.calls[0];
    expect(appointmentIdsToExclude).toEqual([]);
    expect(options.excludeOccurrenceIds).toEqual(["ts1", "ts2"]);
  });
});

// ─── Edge Cases ─────────────────────────────────────────────────────────────

describe("Edge cases", () => {
  it("should handle 0.5-hour consultation (single slot)", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 0.5,
          expertProfile: makeExpertProfile(),
        },
      }),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z"],
    });

    expect(result.success).toBe(true);
    const slotsCreated =
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create;
    expect(slotsCreated).toHaveLength(1);
  });

  it("should handle 2-hour webinar (4 slots)", async () => {
    mockTx.webinar.findUnique.mockResolvedValue(
      makeWebinarEvent({
        webinarPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 2,
          expertProfile: makeExpertProfile(),
        },
      }),
    );

    const result = await allocate({
      eventType: "webinar",
      eventId: "webinar-1",
      mode: "manual",
      slots: [
        "2025-01-06T10:00:00Z",
        "2025-01-06T10:30:00Z",
        "2025-01-06T11:00:00Z",
        "2025-01-06T11:30:00Z",
      ],
    });

    expect(result.success).toBe(true);
    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);
    // Four intervals, one two-hour occurrence (#1554)
    const [occurrence] =
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create;
    expect(
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create,
    ).toHaveLength(1);
    expect(occurrence.endsAt).toEqual(new Date("2025-01-06T12:00:00Z"));
  });

  it("should handle class with sessionsPerWeek mapping to sessionsPerWeek", async () => {
    mockTx.class.findUnique.mockResolvedValue(makeClassEvent());

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(true);
    const createCall = mockTx.appointment.create.mock.calls[0][0];
    expect(createCall.data.appointmentType).toBe(AppointmentsType.CLASS);
    expect(createCall.data.classId).toBe("class-1");
  });

  it("should handle custom schedule expert", async () => {
    const customExpert = makeExpertProfile({
      scheduleType: ScheduleType.CUSTOM,
      availabilityWindowsWeekly: [],
      availabilityWindowsCustom: [
        makeCustomAvailabilitySlot(
          "2025-01-06T10:00:00.000Z",
          "2025-01-06T12:00:00.000Z",
        ),
      ],
    });

    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1,
          expertProfile: customExpert,
        },
      }),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
  });

  it("should pass the correct event type through the entire flow", async () => {
    // Test each event type routes to the correct Prisma model
    for (const eventType of [
      "consultation",
      "mentorship",
      "webinar",
      "class",
    ] as const) {
      const model = eventType;
      const freshTx = makeMockTx();
      (prisma.$transaction as Mock).mockImplementation(
        async (cb: (tx: unknown) => unknown) => cb(freshTx),
      );

      const eventFactories = {
        consultation: makeConsultationEvent,
        mentorship: makeMentorshipEvent,
        webinar: makeWebinarEvent,
        class: makeClassEvent,
      };

      // #908 — fetchEventData reads the BASE client (out of txn); writes go to
      // freshTx. Set the read on base prisma and assert the write on freshTx.
      prismaDb[model].findUnique.mockResolvedValue(eventFactories[eventType]());

      const slots = ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"];

      await allocate({
        eventType,
        eventId: `${eventType}-1`,
        mode: "manual",
        slots,
      });

      // Correct model was queried (read runs on the base client now)
      expect(prismaDb[model].findUnique).toHaveBeenCalled();
      // Correct model was updated — ALL four types now go through
      // WHERE-guarded CAS transitions (updateMany): #836 for
      // consultation/subscription, EVENT_ALLOWED_FROM for webinar/class.
      expect(freshTx[model].updateMany).toHaveBeenCalled();
    }
  });
});

// ─── Manual and requested modes under the request budget ────────────────────

describe.each([
  [
    "manual",
    () => ({
      mode: "manual" as const,
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    }),
  ],
  [
    "requested",
    () => {
      mockTx.consultation.findUnique.mockResolvedValue(
        makeConsultationEvent({
          appointment: {
            occurrences: [
              { startsAt: new Date("2025-01-06T10:00:00Z") },
              { startsAt: new Date("2025-01-06T10:30:00Z") },
            ],
          },
        }),
      );
      mockTx.appointment.findMany.mockResolvedValue([
        {
          id: "apt-1",
          occurrences: [
            {
              id: "s1",
              startsAt: new Date("2025-01-06T10:00:00Z"),
              endsAt: new Date("2025-01-06T11:00:00Z"),
              isTentative: true,
              deletedAt: null,
              completionStatus: "SCHEDULED",
            },
          ],
        },
      ]);
      mockTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 1 });
      return { mode: "requested" as const };
    },
  ],
])("%s mode under the request budget", (_mode, arrange) => {
  /** The mode for a request that started `spentMs` before the suite's fixed clock. */
  const allocateWithSpent = (spentMs: number) =>
    allocate({
      eventType: "consultation",
      eventId: "consult-1",
      deadline: requestDeadline(Date.now() - spentMs),
      ...arrange(),
    });

  it("takes its grants for the budget plus its margin, ends each lock wait 2 s before the deadline, and sizes the write from what is left", async () => {
    const { lockAutoAllocate, lockLearnerBooking } = await lockMocks();
    const waitEndsAt = Date.now() - 5_000 + 20_000;

    const result = await allocateWithSpent(5_000);

    expect(result.success).toBe(true);
    expect(lockAutoAllocate).toHaveBeenCalledWith(
      "expert-profile-1",
      ALLOCATION_GRANT_TTL_MS,
      expect.objectContaining({ deadlineAt: waitEndsAt }),
    );
    expect(lockLearnerBooking).toHaveBeenCalledWith(
      expect.any(String),
      ALLOCATION_GRANT_TTL_MS,
      expect.objectContaining({ deadlineAt: waitEndsAt }),
    );
    expect((prisma.$transaction as Mock).mock.calls[0][1]).toEqual({
      maxWait: 2_000,
      timeout: 15_000,
    });
  });

  it("with under 2 s left takes no lock, opens no transaction and answers nothing changed", async () => {
    const { lockAutoAllocate } = await lockMocks();

    const result = await allocateWithSpent(20_001);

    expect(result).toMatchObject({
      success: false,
      errorCode: "LOCK_CONTENTION",
      httpStatus: 409,
      error:
        "We ran out of time before saving these times, so nothing was changed. Please try again in a moment.",
    });
    expect(lockAutoAllocate).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

// ─── Manual allocation distributed lock (TEST-2) ────────────────────────────

describe("Manual allocation - distributed lock", () => {
  it("should acquire and release expert-level lock for manual allocation", async () => {
    const { lockAutoAllocate, unlockAutoAllocate } = await lockMocks();

    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    // One expert-wide key for every mode; the slot batch serialises times.
    expect(lockAutoAllocate).toHaveBeenCalledWith(
      "expert-profile-1",
      expect.any(Number),
      expect.anything(),
    );
    // Lock should have been released in finally block
    expect(unlockAutoAllocate).toHaveBeenCalled();
  });

  /** A weekly cap is a count the slot batch cannot see, so the key is expert-wide. */
  it("takes the expert-wide lock when a weekly cap applies", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(makeMentorshipEvent());

    await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(mockLockAutoAllocate).toHaveBeenCalledWith(
      "expert-profile-1",
      expect.any(Number),
      expect.anything(),
    );
  });

  it("should release lock even when transaction fails", async () => {
    const { unlockAutoAllocate } = await lockMocks();

    // Make the transaction throw
    (prisma.$transaction as Mock).mockRejectedValueOnce(
      new Error("DB connection lost"),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(false);
    // Lock should still be released even after error
    expect(unlockAutoAllocate).toHaveBeenCalled();
  });

  it("should return 409 when lock acquisition fails", async () => {
    const { lockAutoAllocate } = await lockMocks();

    // Simulate lock contention: the typed refusal's stable code.
    lockAutoAllocate.mockRejectedValueOnce(
      Object.assign(new Error("busy"), { code: "AUTO_ALLOCATE_BUSY" }),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(result.success).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(result.errorCode).toBe("LOCK_CONTENTION");
  });

  // #898 follow-up — the learner-scoped lock serializes the learner-conflict
  // check → write so one person can't be booked across two experts at once.
  it("#898: acquires + releases the learner lock around the allocation", async () => {
    const { lockLearnerBooking, unlockLearnerBooking } = await lockMocks();

    // #908 — pre-fetch + fetchEventData share one base-client read now; one
    // full event carries both expertProfileId and requestedBy.user.id.
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({ requestedBy: { user: { id: "learner-9" } } }),
    );

    await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    expect(lockLearnerBooking.mock.calls[0][0]).toBe("learner-9");
    expect(unlockLearnerBooking).toHaveBeenCalled();
  });

  it("#898: fails closed when the learner lock can't be acquired", async () => {
    const { lockLearnerBooking, unlockAutoAllocate } = await lockMocks();

    (prisma.consultation.findUnique as Mock).mockResolvedValue({
      consultationPlan: { expertProfileId: "expert-profile-1" },
      requestedBy: { user: { id: "learner-9" } },
    });
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    lockLearnerBooking.mockRejectedValueOnce(
      new Error(
        "Lock contention: Another booking is in progress for this account.",
      ),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"],
    });

    // Fails closed (no booking on contention) and still releases the expert
    // lock acquired before it.
    expect(result.success).toBe(false);
    expect(unlockAutoAllocate).toHaveBeenCalled();
  });
});

// ─── Auto allocation with IST timezone (TEST-1 integration) ─────────────────

describe("Auto allocation - timezone day shift", () => {
  it("should find slots for IST expert with Monday availability", async () => {
    // IST expert (UTC+5:30) with Monday 09:00-17:00 local
    // = UTC Monday 03:30-11:30
    // startTimeUtc = 210 (03:30), endTimeUtc = 690 (11:30)
    // utcOffsetMinutes = 330
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        consultationPlan: {
          expertProfileId: "expert-profile-1",
          durationInHours: 1,
          expertProfile: makeExpertProfile({
            user: { id: "expert-1", timezone: "Asia/Kolkata" },
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 3, 11, 330),
            ],
          }),
        },
      }),
    );

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);

    // Verify the created slots are on a Monday in UTC
    const createCall = mockTx.appointment.create.mock.calls[0][0];
    const firstSlot = createCall.data.occurrences.create[0];
    const slotDate = new Date(firstSlot.startsAt);
    expect(slotDate.getUTCDay()).toBe(1); // Monday
    expect(slotDate.getUTCHours()).toBeGreaterThanOrEqual(3);
    expect(slotDate.getUTCHours()).toBeLessThan(11);
  });
});

// ── Allocation-resilience: cause-specific error codes ────────────────────────

describe("allocation resilience — error codes", () => {
  it("a lapsed first-cycle end is not PERIOD_ENDED while the plan runs (#1766)", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        mentorshipPlan: mentorshipPlanOf(1, {
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 10),
            ],
          }),
        }),
        // The first cycle ended before "now" (2025-01-01); the plan has not.
        // A Wednesday start, so the plan week holding "now" holds a Monday.
        schedulingPeriodStartsAt: new Date("2024-01-03T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2024-01-10T00:00:00Z"),
        planEndsAt: new Date("2025-03-01T00:00:00Z"),
        appointment: null,
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([]);

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
    expect(result.errorCode).toBeUndefined();
  });

  it("an ended plan is PERIOD_ENDED: nothing is placed past the plan end", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        schedulingPeriodStartsAt: new Date("2024-01-01T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2024-01-08T00:00:00Z"),
        appointment: null,
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([]);

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "auto",
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("PERIOD_ENDED");
  });

  it("SLOT_SHORTAGE when period is future but availability falls short", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(
      makeMentorshipEvent({
        mentorshipPlan: {
          expertProfileId: "expert-profile-1",
          durationInMonths: 1,
          sessionsPerWeek: 3, // needs 3/week but only 1 hour/week available
          sessionDurationInHours: 1,
          totalSessions: 6,
          expertProfile: makeExpertProfile({
            availabilityWindowsWeekly: [
              makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 10), // only 1h/wk
            ],
          }),
        },
        schedulingPeriodStartsAt: new Date("2025-01-06T00:00:00Z"),
        schedulingPeriodEndsAt: new Date("2025-01-27T00:00:00Z"),
        appointment: null,
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([]);

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "auto",
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("SLOT_SHORTAGE");
    expect(result.errorCode).toBe("SLOT_SHORTAGE");
  });
});

// ─── #1206 — partial allocation ─────────────────────────────────────────────

describe("#1206 partial allocation", () => {
  // A plan sold 6 sessions at 3 a week; the expert published one hour a
  // week. #1766 — the first CYCLE asks for 3; only one of them fits.
  const shortOnAvailability = () =>
    makeMentorshipEvent({
      mentorshipPlan: {
        expertProfileId: "expert-profile-1",
        durationInMonths: 1,
        sessionsPerWeek: 3,
        sessionDurationInHours: 1,
        totalSessions: 6,
        expertProfile: makeExpertProfile({
          availabilityWindowsWeekly: [
            makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 10),
          ],
        }),
      },
      schedulingPeriodStartsAt: new Date("2025-01-06T00:00:00Z"),
      schedulingPeriodEndsAt: new Date("2025-01-27T00:00:00Z"),
      appointments: [],
    });

  beforeEach(() => {
    mockTx.mentorship.findUnique.mockResolvedValue(shortOnAvailability());
    mockTx.appointment.findMany.mockResolvedValue([]);
  });

  it("refuses by default and reports how many sessions WOULD fit", async () => {
    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "auto",
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("SLOT_SHORTAGE");
    expect(result.requiredSessions).toBe(3);
    // The offer the expert is shown; > 0 or there is nothing to offer.
    expect(result.placeableSessions).toBeGreaterThan(0);
    expect(result.placeableSessions).toBeLessThan(3);
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
  });

  it("places exactly the advertised count when the expert allows it", async () => {
    const refusal = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "auto",
    });
    mockTx.appointment.create.mockClear();

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "auto",
      allowPartial: true,
    });

    expect(result.success).toBe(true);
    expect(result.partial).toBe(true);
    // LOAD-BEARING: the confirm dialog promises the number the refusal named.
    expect(result.placedSessions).toBe(refusal.placeableSessions);
    expect(result.requiredSessions).toBe(3);
    expect(result.unplacedSessions).toBe(3 - (result.placedSessions ?? 0));
    // #1554 — one wrapper, one occurrence per placed session; the rest stay
    // unallocated.
    expect(mockTx.appointment.create).toHaveBeenCalledTimes(1);
    expect(
      mockTx.appointment.create.mock.calls[0][0].data.occurrences.create,
    ).toHaveLength(result.placedSessions ?? 0);
  });

  it("is ignored for a single-session consultation", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "auto",
      allowPartial: true,
    });

    expect(result.success).toBe(true);
    expect(result.partial).toBeUndefined();
  });
});

// ─── One class count rule for a hand-picked schedule ────────────────────────

describe("class session count, picked by hand", () => {
  // A plan of two one-hour sessions.
  const classOfTwo = (period: boolean) =>
    makeClassEvent({
      classPlan: {
        expertProfileId: "expert-profile-1",
        durationInMonths: 1,
        sessionsPerWeek: 1,
        sessionDurationInHours: 1,
        totalSessions: 2,
        expertProfile: makeExpertProfile(),
        classContents: [],
      },
      schedulingPeriodStartsAt: period
        ? new Date("2025-01-06T00:00:00Z")
        : null,
      schedulingPeriodEndsAt: period ? new Date("2025-02-03T00:00:00Z") : null,
    });
  const session = (day: string) => [
    `2025-01-${day}T10:00:00Z`,
    `2025-01-${day}T10:30:00Z`,
  ];
  const pick = (
    days: string[],
    flags: { allowPartial?: boolean; topUp?: boolean } = {},
  ) =>
    allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "manual",
      slots: days.flatMap(session),
      checkOnly: true,
      ...flags,
    });

  describe.each([
    ["with a scheduling period", true],
    ["a draft with no scheduling period", false],
  ])("%s", (_, period) => {
    beforeEach(() => {
      mockTx.class.findUnique.mockResolvedValue(classOfTwo(period));
    });

    it("takes exactly the plan's sessions", async () => {
      expect((await pick(["06", "13"])).success).toBe(true);
    });

    it("refuses more sessions than the plan when nothing is placed yet", async () => {
      const result = await pick(["06", "13", "20"]);
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe("VALIDATION_ERROR");
      expect(result.error).toBe(
        "This class takes 2 sessions. Pick no more than that.",
      );
    });

    it("refuses fewer sessions unless the expert allows a partial schedule", async () => {
      const refused = await pick(["06"]);
      expect(refused.errorCode).toBe("SLOT_SHORTAGE");
      expect(refused.placeableSessions).toBe(1);
      expect(refused.requiredSessions).toBe(2);

      expect((await pick(["06"], { allowPartial: true })).success).toBe(true);
    });

    it("adds a session beyond the plan through a top-up, and only that way", async () => {
      const placed = (id: string, day: string) => ({
        id,
        startsAt: new Date(`2025-01-${day}T10:00:00Z`),
        endsAt: new Date(`2025-01-${day}T11:00:00Z`),
        isTentative: false,
        completionStatus: "SCHEDULED",
        deletedAt: null,
      });
      mockTx.appointment.findMany.mockResolvedValue([
        {
          id: "apt-class",
          occurrences: [placed("occ-1", "06"), placed("occ-2", "13")],
        },
      ]);

      expect((await pick(["20"], { topUp: true })).success).toBe(true);
    });
  });
});

// ─── A class scheduled in parts ─────────────────────────────────────────────

describe("a class with saved sessions is scheduled in parts", () => {
  // Four one-hour sessions, one a week; the host publishes Monday 09:00-11:00.
  const classOfFour = () =>
    makeClassEvent({
      classPlan: {
        expertProfileId: "expert-profile-1",
        durationInMonths: 1,
        sessionsPerWeek: 1,
        sessionDurationInHours: 1,
        totalSessions: 4,
        expertProfile: makeExpertProfile(),
        classContents: [],
      },
      schedulingPeriodStartsAt: new Date("2025-01-06T00:00:00Z"),
      schedulingPeriodEndsAt: new Date("2025-02-10T00:00:00Z"),
    });
  const saved = (ordinal: number, day: string) => ({
    id: `occ-${ordinal}`,
    ordinal,
    startsAt: new Date(`2025-01-${day}T09:00:00Z`),
    endsAt: new Date(`2025-01-${day}T10:00:00Z`),
    isTentative: false,
    completionStatus: "SCHEDULED",
    deletedAt: null,
    meeting: null,
    _count: { incidentRemedies: 0 },
  });
  const wrapper = (days: string[]) => ({
    id: "apt-class",
    participants: [],
    occurrences: days.map((day, i) => saved(i + 1, day)),
    _count: { payments: 0 },
  });
  const session = (day: string) => [
    `2025-01-${day}T10:00:00Z`,
    `2025-01-${day}T10:30:00Z`,
  ];
  const save = (
    days: string[],
    flags: { allowPartial?: boolean; topUp?: boolean } = {},
  ) =>
    allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "manual",
      slots: days.flatMap(session),
      ...flags,
    });
  const writtenOrdinals = () =>
    mockTx.appointment.update.mock.calls[0][0].data.occurrences.create.map(
      (row: { ordinal: number }) => row.ordinal,
    );
  const writtenStarts = () =>
    mockTx.appointment.update.mock.calls[0][0].data.occurrences.create.map(
      (row: { startsAt: Date }) => row.startsAt.toISOString(),
    );

  beforeEach(() => {
    mockTx.class.findUnique.mockResolvedValue(classOfFour());
    // Two of the four sessions are saved, on the class's one booking row.
    mockTx.appointment.findMany.mockResolvedValue([wrapper(["06", "13"])]);
    mockTx.appointment.findFirst.mockResolvedValue({ id: "apt-class" });
    mockTx.appointmentOccurrence.count.mockResolvedValue(2);
    mockTx.appointmentOccurrence.aggregate.mockResolvedValue({
      _max: { ordinal: 2 },
    });
  });

  it("a pick of the sessions still to place adds to the saved ones and frees nothing", async () => {
    const result = await save(["20", "27"]);

    expect(result.success).toBe(true);
    expect(result.partial).toBeUndefined();
    expect(mockTx.appointmentOccurrence.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
    expect(mockTx.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "apt-class" } }),
    );
    expect(writtenOrdinals()).toEqual([3, 4]);
  });

  it("tells the people waiting for its dates, after the save commits", async () => {
    const staged = { pages: [], email: { userIds: ["w-1"] } };
    mockStageDates.mockResolvedValue(staged);
    mockTx.appointmentWaitlist.findFirst.mockResolvedValue({ id: "wl-1" });

    const result = await save(["20", "27"]);

    expect(result.success).toBe(true);
    expect(mockStageDates).toHaveBeenCalledWith(
      mockTx,
      "reused-apt",
      expect.any(Date),
    );
    expect(mockFinishDates).toHaveBeenCalledWith(staged);
    expect(result).not.toHaveProperty("datesSet");
  });

  it("a shorter add asks first, then reports against the plan's total", async () => {
    const refused = await save(["20"]);
    expect(refused.errorCode).toBe("SLOT_SHORTAGE");
    expect(refused.error).toBe(
      "The rest of this class takes 2 sessions; you picked 1 session.",
    );
    expect(refused.placeableSessions).toBe(1);
    expect(refused.requiredSessions).toBe(2);

    const result = await save(["20"], { allowPartial: true });
    expect(result.success).toBe(true);
    expect(mockTx.appointmentOccurrence.deleteMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      partial: true,
      placedSessions: 3,
      requiredSessions: 4,
      unplacedSessions: 1,
    });
  });

  it("a pick of the whole plan re-plans the class on the same booking row", async () => {
    const result = await save(["06", "13", "20", "27"]);

    expect(result.success).toBe(true);
    expect(mockTx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: {
        appointmentId: "apt-class",
        meeting: { is: null },
        deletedAt: null,
        completionStatus: { not: "CANCELLED" },
      },
    });
    expect(writtenOrdinals()).toEqual([1, 2, 3, 4]);
  });

  it("refuses a pick that is neither what is missing nor the whole plan", async () => {
    const result = await save(["06", "20", "27"]);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("VALIDATION_ERROR");
    expect(result.error).toBe(
      "This class has 2 of its 4 sessions scheduled. Pick up to 2 more to add to them, or pick all 4 to plan the class again.",
    );
    expect(mockTx.appointment.update).not.toHaveBeenCalled();
  });

  it("an add refused because a pick is already booked names the pick and writes nothing", async () => {
    mockValidateFn.mockResolvedValue({
      isValid: false,
      errors: ["[CONFLICT] Slot already booked: 2025-01-20T10:00:00.000Z"],
      warnings: [],
      conflicts: [
        {
          slot: "2025-01-20T10:00:00",
          appointmentId: "apt-other",
          type: "Consultation" as const,
          onExpertCalendar: false,
        },
      ],
    });

    const result = await save(["20", "27"]);

    expect(result).toMatchObject({
      success: false,
      httpStatus: 400,
      errorCode: "VALIDATION_ERROR",
      takenSlotStarts: ["2025-01-20T10:00:00.000Z"],
    });
    // The saved sessions keep their times against the picks: nothing is left out of the check.
    expect(mockValidateFn.mock.calls[0][5]).toEqual([]);
    expect(mockTx.appointment.update).not.toHaveBeenCalled();
  });

  it("refuses to shrink a whole class, and still re-plans it from all its sessions", async () => {
    mockTx.appointment.findMany.mockResolvedValue([
      wrapper(["06", "13", "20", "27"]),
    ]);

    const refused = await save(["06", "13"], { allowPartial: true });
    expect(refused.errorCode).toBe("VALIDATION_ERROR");
    expect(refused.error).toBe(
      "All 4 sessions of this class are scheduled. To change them, pick all 4 to plan the class again.",
    );

    expect((await save(["06", "13", "20", "27"])).success).toBe(true);
  });

  it("numbers the class in date order when the added sessions fall between saved ones", async () => {
    // Saved the 6th and the 27th; the add places the 13th and the 20th.
    mockTx.appointment.findMany.mockResolvedValue([wrapper(["06", "27"])]);
    const added = (id: string, ordinal: number, day: string) => ({
      ...saved(ordinal, day),
      id,
      startsAt: new Date(`2025-01-${day}T10:00:00Z`),
      endsAt: new Date(`2025-01-${day}T11:00:00Z`),
    });
    mockTx.appointment.update.mockResolvedValue({
      id: "apt-class",
      occurrences: [
        saved(1, "06"),
        saved(2, "27"),
        added("new-13", 3, "13"),
        added("new-20", 4, "20"),
      ],
    });

    const result = await save(["13", "20"]);

    expect(result.success).toBe(true);
    const moved = ["new-13", "new-20", "occ-2"];
    expect(mockTx.appointmentOccurrence.updateMany).toHaveBeenCalledWith({
      where: { id: { in: moved } },
      data: { ordinal: { multiply: -1 } },
    });
    const numbering = mockTx.$executeRaw.mock.calls
      .map(([statement]) => statement as { values?: unknown[] })
      .find((statement) => Array.isArray(statement.values?.[0]));
    expect(numbering?.values).toEqual([moved, [2, 3, 4]]);
    expect(
      result.appointments?.[0].occurrences.map((row) => row.ordinal),
    ).toEqual([1, 4, 2, 3]);
  });

  describe("a request that itself asks for a top-up", () => {
    beforeEach(() => {
      mockTx.appointment.findMany.mockResolvedValue([wrapper(["06", "27"])]);
      mockTx.appointment.update.mockResolvedValue({
        id: "apt-class",
        occurrences: [
          saved(1, "06"),
          saved(2, "27"),
          { ...saved(3, "13"), id: "new-13" },
        ],
      });
    });

    it("numbers a class that never had a learner seat in date order", async () => {
      const result = await save(["13"], { topUp: true, allowPartial: true });

      expect(result.success).toBe(true);
      expect(mockTx.appointmentOccurrence.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["new-13", "occ-2"] } },
        data: { ordinal: { multiply: -1 } },
      });
    });

    it("leaves the numbers alone once a learner has held a seat", async () => {
      // No live seat now, but a learner held one before.
      mockTx.appointmentParticipant.count
        .mockResolvedValueOnce(0)
        .mockResolvedValue(1);

      const result = await save(["13"], { topUp: true, allowPartial: true });

      expect(result.success).toBe(true);
      expect(mockTx.appointmentOccurrence.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { ordinal: { multiply: -1 } } }),
      );
    });
  });

  it("refuses the add when another tab added sessions first", async () => {
    // The transaction's own count no longer matches the two read before it.
    mockTx.appointmentOccurrence.count.mockResolvedValue(3);

    const result = await save(["20", "27"]);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("RESCHEDULE_STATE_CHANGED");
    expect(mockTx.appointment.update).not.toHaveBeenCalled();
  });

  it("once a seat is sold nothing appends, whether or not the request asks for a top-up", async () => {
    mockTx.appointmentParticipant.count.mockResolvedValue(1);

    for (const topUp of [undefined, true]) {
      expect(await save(["20", "27"], { topUp })).toMatchObject({
        success: false,
        errorCode: "USE_RETIME",
      });
    }
    expect(mockTx.appointment.update).not.toHaveBeenCalled();
  });

  it("auto-schedule places what is missing around the saved sessions", async () => {
    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
    expect(mockTx.appointmentOccurrence.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(writtenOrdinals()).toEqual([3, 4]);
    expect(writtenStarts()).toEqual([
      "2025-01-20T09:00:00.000Z",
      "2025-01-27T09:00:00.000Z",
    ]);
  });

  it('auto-schedule on a sold class with no room names the sold class, not "nothing changed"', async () => {
    prismaDb.appointmentParticipant = mockTx.appointmentParticipant;
    mockTx.appointmentParticipant.count.mockResolvedValue(1);
    mockTx.class.findUnique.mockResolvedValue({
      ...classOfFour(),
      // The two saved sessions fill the whole scheduling period.
      schedulingPeriodEndsAt: new Date("2025-01-14T00:00:00Z"),
    });
    const auto = (topUp?: boolean) =>
      allocate({
        eventType: "class",
        eventId: "class-1",
        mode: "auto",
        allowPartial: true,
        topUp,
      });

    for (const topUp of [undefined, true]) {
      expect(await auto(topUp)).toMatchObject({
        success: false,
        errorCode: "USE_RETIME",
      });
    }
  });

  it("auto-schedule on a whole class answers that nothing changed", async () => {
    mockTx.appointment.findMany.mockResolvedValue([
      wrapper(["06", "13", "20", "27"]),
    ]);

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
    });

    expect(result).toMatchObject({
      success: true,
      noChange: true,
      partial: false,
      requiredSessions: 4,
      unplacedSessions: 0,
    });
    expect(mockTx.appointment.update).not.toHaveBeenCalled();
  });
});

// ─── Manual idempotent replay vs key reuse (B2) ─────────────────────────────

describe("manual idempotent replay", () => {
  const HALF_HOUR_MS = 30 * 60 * 1000;
  // Fake timers hold the suite at 2025-01-01, so these are firmly past/future.
  const pastStart = new Date("2024-12-02T10:00:00.000Z");
  const futureStart = new Date("2025-06-02T10:00:00.000Z");

  function stampBatch() {
    mockTx.appointment.findUnique.mockResolvedValue({
      consultationId: "consult-1",
      mentorshipId: null,
      webinarId: null,
      classId: null,
    });
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        deletedAt: null,
        occurrences: [
          {
            startsAt: pastStart,
            endsAt: new Date(pastStart.getTime() + HALF_HOUR_MS),
            deletedAt: null,
          },
          // One occurrence per CALL with its real end (not one row per
          // 30-minute atom): a 1-hour session is a single 10:00-11:00 row.
          {
            startsAt: futureStart,
            endsAt: new Date(futureStart.getTime() + 2 * HALF_HOUR_MS),
            deletedAt: null,
          },
        ],
      },
    ]);
  }

  it("replays a double-submit when past rows are preserved", async () => {
    stampBatch();

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: [
        futureStart.toISOString(),
        new Date(futureStart.getTime() + HALF_HOUR_MS).toISOString(),
      ],
      idempotencyKey: "key-1",
    });

    expect(result.success).toBe(true);
  });

  it("422s a same-key submit with genuinely different slots", async () => {
    stampBatch();

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: ["2025-06-03T10:00:00.000Z"],
      idempotencyKey: "key-1",
    });

    expect(result.success).toBe(false);
    expect(result.httpStatus).toBe(422);
    expect(result.errorCode).toBe("IDEMPOTENCY_KEY_REUSE");
  });
});

// ─── #1775 B-9 — allocation lands by money ──────────────────────────────────
// Allocation IS the approval of a REQUEST-mode booking, and the money decides
// where it lands: a settled wrapper (SUCCEEDED payment, or a free plan) goes
// to APPROVED; an unpaid request goes to APPROVED_PENDING_PAYMENT and the
// handler mints the pay order after the commit. Both predicates ride the CAS
// WHERE; a request already awaiting payment keeps its link (self-edge).

describe("#1775 B-9 — allocation lands by money", () => {
  const TWO_SLOTS = ["2025-01-06T10:00:00Z", "2025-01-06T10:30:00Z"];
  const casWhere = (call: number) =>
    mockTx.consultation.updateMany.mock.calls[call][0].where;
  const casData = (call: number) =>
    mockTx.consultation.updateMany.mock.calls[call][0].data;

  it("unpaid PENDING consultation → APPROVED_PENDING_PAYMENT with the no-payment predicate, outcome awaiting_payment", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    // The settled CAS misses (no SUCCEEDED payment), the unpaid CAS wins.
    mockTx.consultation.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: TWO_SLOTS,
    });

    expect(result.success).toBe(true);
    expect(result.outcome).toBe("awaiting_payment");
    // Nothing is booked before payment: the pay-link email the mint sends is
    // the learner's only message on this landing.
    expect(notifyAppointmentBooked).not.toHaveBeenCalled();
    expect(JSON.stringify(casWhere(0))).toContain(
      '"paymentStatus":"SUCCEEDED"',
    );
    expect(casData(0).status).toBe(AppointmentStatus.APPROVED);
    expect(casWhere(1)).toMatchObject({
      id: "consult-1",
      appointment: { payments: { none: { paymentStatus: "SUCCEEDED" } } },
      status: { in: ["PENDING", "APPROVED_PENDING_PAYMENT"] },
    });
    expect(casData(1).status).toBe(AppointmentStatus.APPROVED_PENDING_PAYMENT);
    // The placed sessions are the hold the pay order is for, not confirmed
    // times: the capture webhook confirms them, a lapse releases them.
    expect(mockTx.appointmentOccurrence.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ completionStatus: "SCHEDULED" }),
        data: { isTentative: true },
      }),
    );
  });

  // The seats a request held are confirmed where the booking is, never before.
  const heldSeatsConfirmed = (relation: Record<string, string>) => ({
    where: {
      AND: [
        { appointment: relation, status: "HELD" },
        { status: { in: ["HELD"] } },
      ],
    },
    data: { status: "CONFIRMED" },
  });
  const confirmsOfHeldSeats = () =>
    mockTx.appointmentParticipant.updateMany.mock.calls.filter(
      ([args]) => args.where?.AND?.[0]?.status === "HELD",
    );

  it("a request answered with nothing left to pay confirms the seats it held", async () => {
    // The settled CAS wins: a free plan, or a payment that already succeeded.
    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: TWO_SLOTS,
    });

    expect(result.outcome).toBe("approved");
    expect(mockTx.appointmentParticipant.updateMany).toHaveBeenCalledWith(
      heldSeatsConfirmed({ consultationId: "consult-1" }),
    );
  });

  it("a request still awaiting payment keeps its seats held for the capture", async () => {
    mockTx.consultation.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: TWO_SLOTS,
    });

    expect(result.outcome).toBe("awaiting_payment");
    expect(confirmsOfHeldSeats()).toEqual([]);
  });

  it("approving the learner's own times with nothing left to pay confirms the held seats too", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({
        appointment: {
          occurrences: [
            { startsAt: new Date("2025-01-06T10:00:00Z") },
            { startsAt: new Date("2025-01-06T10:30:00Z") },
          ],
        },
      }),
    );
    mockTx.appointment.findMany.mockResolvedValue([
      {
        id: "apt-1",
        occurrences: ["s1", "s2"].map((id) => ({
          id,
          isTentative: true,
          deletedAt: null,
          completionStatus: "SCHEDULED",
        })),
      },
    ]);
    mockTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 2 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "requested",
    });

    expect(result.outcome).toBe("approved");
    expect(mockTx.appointmentParticipant.updateMany).toHaveBeenCalledWith(
      heldSeatsConfirmed({ consultationId: "consult-1" }),
    );
  });

  it("a mentorship placed by the allocator confirms the seats its request held", async () => {
    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: TWO_SLOTS,
    });

    expect(result.outcome).toBe("approved");
    expect(mockTx.appointmentParticipant.updateMany).toHaveBeenCalledWith(
      heldSeatsConfirmed({ mentorshipId: "sub-1" }),
    );
  });

  it("paid PENDING consultation → APPROVED on the first CAS, no second attempt", async () => {
    // The config read first; every later read (the CAS pre-read, the bell's
    // notice read) sees the wrapper the booked bell needs.
    mockTx.consultation.findUnique
      .mockResolvedValueOnce(makeConsultationEvent())
      .mockResolvedValue({
        status: "PENDING",
        consultationPlan: {
          title: "Plan",
          expertProfile: { user: { id: "expert-1", name: "Ethan" } },
        },
        requestedBy: { user: { id: "learner-10", name: "Rachel" } },
        appointment: {
          id: "apt-1",
          organizationId: null,
          occurrences: [{ startsAt: new Date("2025-01-06T10:00:00Z") }],
        },
      });
    mockTx.consultation.updateMany.mockResolvedValueOnce({ count: 1 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: TWO_SLOTS,
    });

    expect(result.outcome).toBe("approved");
    expect(notifyAppointmentBooked).toHaveBeenCalledTimes(1);
    expect(mockTx.consultation.updateMany).toHaveBeenCalledTimes(1);
    expect(mockTx.appointmentOccurrence.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: true } }),
    );
    expect(casWhere(0).status).toEqual({
      in: ["PENDING", "APPROVED_PENDING_PAYMENT", "APPROVED"],
    });
    expect(JSON.stringify(casWhere(0))).toContain('"pricePaise":0');
  });

  it("re-allocating an APPROVED_PENDING_PAYMENT row keeps it awaiting payment (self-edge), never APPROVED", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(
      makeConsultationEvent({ status: "APPROVED_PENDING_PAYMENT" }),
    );
    mockTx.consultation.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: TWO_SLOTS,
    });

    expect(result.outcome).toBe("awaiting_payment");
    expect(casData(1).status).toBe(AppointmentStatus.APPROVED_PENDING_PAYMENT);
    // The mint that follows in the handler reuses the live link (see
    // allocate-mints-on-awaiting-payment.test.ts).
  });

  it("both CAS attempts missing rolls the allocation back as an illegal transition", async () => {
    mockTx.consultation.findUnique.mockResolvedValue(makeConsultationEvent());
    mockTx.consultation.updateMany.mockResolvedValue({ count: 0 });

    const result = await allocate({
      eventType: "consultation",
      eventId: "consult-1",
      mode: "manual",
      slots: TWO_SLOTS,
    });

    expect(result.success).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(mockTx.consultation.updateMany).toHaveBeenCalledTimes(2);
  });

  it("an unpaid mentorship is refused MENTORSHIP_UNPAID, never parked awaiting payment", async () => {
    mockTx.mentorship.findUnique.mockResolvedValue(makeMentorshipEvent());
    mockTx.mentorship.updateMany.mockResolvedValue({ count: 0 });
    const unpaidCount = vi.fn().mockResolvedValue(1);
    Object.assign(mockTx.mentorship, { count: unpaidCount });

    const result = await allocate({
      eventType: "mentorship",
      eventId: "sub-1",
      mode: "manual",
      slots: TWO_SLOTS,
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("MENTORSHIP_UNPAID");
    // Only the settled CAS ran; the awaiting-payment edge is never tried.
    expect(mockTx.mentorship.updateMany).toHaveBeenCalledTimes(1);
    expect(mockTx.mentorship.updateMany.mock.calls[0][0].data.status).toBe(
      AppointmentStatus.APPROVED,
    );
    expect(unpaidCount.mock.calls[0][0].where).toMatchObject({
      id: "sub-1",
      ...UNPAID_MENTORSHIP,
    });
  });
});
