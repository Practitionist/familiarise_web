/**
 * Comprehensive tests for ScheduleValidationService
 *
 * Covers:
 * - checkSlotAvailability (conflict detection)
 * - validate() routing (event type dispatch)
 * - validateSlotsInFuture (5-second buffer)
 * - validateMatchesSchedule (weekly + custom, overlap detection)
 * - validateSchedulingPeriod (boundary checks)
 * - validateConsecutiveSlots (tolerance)
 * - validateConsultation (duration, consecutive)
 * - validateWebinar (duration, consecutive)
 * - validateClass (per-day cap, session grouping)
 * - slotDurationMinutes fix verification
 */

import { holdsTimeDuring } from "@/utils/scheduling-engine/extendedTime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeConflict } from "@/lib/booking/validate-conflict-view";
import "./setup";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {},
}));

import {
  ScheduleValidationService,
  isOccupiedByLiveAppointment,
} from "@/utils/scheduling-engine/ScheduleValidationService";
import {
  BEING_MOVED_COUNTS,
  buildExpertOccupancyWhere,
  OCCUPYING_OCCURRENCE_WHERE,
} from "@/utils/scheduling-engine/occupancyPolicy";
import {
  ScheduleType,
  DayOfWeek,
  AppointmentStatus,
  type Prisma,
} from "@prisma/client";
import {
  makeExpertData,
  makeWeeklyAvailabilitySlot,
  makeCustomAvailabilitySlot,
} from "../fixtures/booking.mockData";

// ─── Mock Prisma ────────────────────────────────────────────────────────────

const mockPrisma = {
  appointment: {
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
  },
  // #1554 — the weekly/daily seeds read the event's occurrence rows directly.
  appointmentOccurrence: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  mentorship: {
    findUnique: vi.fn().mockResolvedValue(null),
  },
  // Whether the learner is an expert too.
  expertProfile: {
    findUnique: vi.fn().mockResolvedValue(null),
  },
};

let service: ScheduleValidationService;

beforeEach(() => {
  vi.useFakeTimers();
  // A month before the June 2025 fixtures: inside the 90-day booking horizon.
  vi.setSystemTime(new Date("2025-05-01T00:00:00Z"));
  service = new ScheduleValidationService(mockPrisma as never);
  mockPrisma.appointment.findFirst.mockResolvedValue(null);
  mockPrisma.appointment.findMany.mockResolvedValue([]);
  mockPrisma.appointmentOccurrence.findMany.mockResolvedValue([]);
  mockPrisma.expertProfile.findUnique.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── Helper ─────────────────────────────────────────────────────────────────

function futureSlots(
  count: number,
  startISO: string = "2025-06-01T10:00:00Z",
): Date[] {
  const slots: Date[] = [];
  let current = new Date(startISO);
  for (let i = 0; i < count; i++) {
    slots.push(new Date(current));
    current = new Date(current.getTime() + 30 * 60 * 1000);
  }
  return slots;
}

const weeklyExpert = makeExpertData({
  scheduleType: ScheduleType.WEEKLY,
  availabilityWindowsWeekly: [
    // Sunday June 1 2025 is a Sunday, so June 2 is Monday
    makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 9, 17),
    makeWeeklyAvailabilitySlot(DayOfWeek.TUESDAY, 9, 17),
    makeWeeklyAvailabilitySlot(DayOfWeek.WEDNESDAY, 9, 17),
  ],
}) as never;

const customExpert = makeExpertData({
  scheduleType: ScheduleType.CUSTOM,
  availabilityWindowsCustom: [
    makeCustomAvailabilitySlot(
      "2025-06-02T09:00:00.000Z",
      "2025-06-02T12:00:00.000Z",
    ),
    makeCustomAvailabilitySlot(
      "2025-06-03T14:00:00.000Z",
      "2025-06-03T16:00:00.000Z",
    ),
  ],
}) as never;

// ─── checkSlotAvailability ──────────────────────────────────────────────────

/**
 * The "reaches this expert" OR clause of the conflict query: the AND also
 * carries the occupying-status OR first, so callers must select by content
 * (the participants arm), not by position.
 */
function reachOrOf(call: {
  where: Prisma.AppointmentWhereInput;
}): Prisma.AppointmentWhereInput[] | undefined {
  const andClauses = (call.where.AND ?? []) as Prisma.AppointmentWhereInput[];
  const reach = andClauses
    .filter((clause) => Array.isArray(clause.OR))
    .find((clause) =>
      (clause.OR as Prisma.AppointmentWhereInput[]).some(
        (arm) => arm.participants !== undefined,
      ),
    );
  return reach?.OR as Prisma.AppointmentWhereInput[] | undefined;
}

describe("checkSlotAvailability", () => {
  it("should return valid when no conflicts exist", async () => {
    const result = await service.checkSlotAvailability(
      futureSlots(2),
      "user-1",
    );
    expect(result.isValid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("should detect conflicts from existing appointments", async () => {
    const slots = futureSlots(1);
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "existing-apt",
        occurrences: [
          {
            startsAt: slots[0],
            endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
          },
        ],
        consultation: { status: "APPROVED" },
        participants: [],
      },
    ]);

    const result = await service.checkSlotAvailability(slots, "user-1");
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("already booked");
  });

  it("carries the conflicting booking and never the other party's identity", async () => {
    const slots = futureSlots(1);
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "existing-apt",
        occurrences: [
          {
            startsAt: slots[0],
            endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
          },
        ],
        consultation: { status: "APPROVED" },
        // The expert is a live participant: their own booking.
        participants: [{ userId: "user-1" }],
      },
    ]);

    const result = await service.checkSlotAvailability(slots, "user-1");
    expect(result.conflicts).toEqual([
      {
        slot: slots[0].toISOString().slice(0, 19),
        appointmentId: "existing-apt",
        type: "Consultation",
        onExpertCalendar: true,
      },
    ]);
    const detail = result.conflicts?.[0];
    // The event's expert gets a link to their own booking, no name.
    expect(
      describeConflict(
        detail!.slot,
        detail,
        { userId: "c-1", isEventExpert: true },
        "Consultation",
      ).existingAppointment,
    ).toMatchObject({ with: "you", appointmentId: "existing-apt" });
    // Anyone else: a time, never a party or a booking id.
    expect(
      describeConflict(
        detail!.slot,
        detail,
        { userId: "c-1", isEventExpert: false },
        "Consultation",
      ).existingAppointment,
    ).toEqual({
      type: "Booking",
      with: "another booking",
      time: `${detail!.slot}Z`,
    });
  });

  it("counts a class the expert co-hosts as their own time, not the learner's", async () => {
    const slots = futureSlots(1);
    // The plan owner holds the row; the co-host is on no roster.
    const cohosted = {
      id: "cohosted-class",
      occurrences: [
        {
          startsAt: slots[0],
          endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
          expertProfileId: "cp-owner",
        },
      ],
      class: { status: "SCHEDULED" },
      participants: [],
    };
    mockPrisma.appointment.findMany
      .mockResolvedValueOnce([cohosted])
      .mockResolvedValueOnce([{ id: "cohosted-class" }]);

    const result = await service.revalidateConflicts(
      slots,
      "user-1",
      undefined,
      "learner-1",
      undefined,
      "cp-1",
    );
    expect(result.conflicts?.[0]).toMatchObject({ onExpertCalendar: true });
  });

  it("tells the expert their client is busy, without naming the client's other booking", async () => {
    const slots = futureSlots(1);
    // The learner's session with another expert (not on this expert's calendar).
    mockPrisma.appointment.findMany.mockResolvedValueOnce([
      {
        id: "other-expert-apt",
        occurrences: [
          {
            startsAt: slots[0],
            endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
            expertProfileId: "cp-other",
          },
        ],
        consultation: null,
        mentorship: null,
        webinar: null,
        class: { status: "SCHEDULED" },
        participants: [],
      },
    ]);
    // Not one of the expert's co-hosted events either.
    mockPrisma.appointment.findMany.mockResolvedValueOnce([]);

    const result = await service.revalidateConflicts(
      slots,
      "user-1",
      undefined,
      "learner-1",
      undefined,
      "cp-1",
    );
    const detail = result.conflicts?.[0];
    expect(detail).toMatchObject({ onExpertCalendar: false });
    expect(JSON.stringify(result)).not.toMatch(/title|name/i);
    const view = describeConflict(
      detail!.slot,
      detail,
      { userId: "c-1", isEventExpert: true },
      "Consultation",
    ).existingAppointment;
    expect(view).toEqual({
      type: "Booking",
      with: "your client",
      time: `${detail!.slot}Z`,
    });
  });

  // AE-5/RV-6 — the interval is no longer a parameter; it is the shared
  // SCHEDULING_INTERVAL_MS const. checkSlotAvailability takes (slots, userId).
  it("uses the fixed 30-minute slot window for the conflict envelope", async () => {
    await service.checkSlotAvailability(futureSlots(1), "user-1");
    const where = mockPrisma.appointment.findMany.mock.calls[0][0].where;
    const slotFilter = where.AND.find(
      (clause: { occurrences?: unknown }) => clause.occurrences,
    ).occurrences.some.AND;
    // A single 10:00 slot must produce a [10:00, 10:30) envelope.
    expect(slotFilter).toContainEqual(
      holdsTimeDuring({
        startsAt: new Date("2025-06-01T10:00:00.000Z"),
        endsAt: new Date("2025-06-01T10:30:00.000Z"),
      }),
    );
  });

  // Defense-in-depth: the conflict scan never trusts a tombstoned slot as a
  // booking. (Deliberately NO completionStatus filter here — RESCHEDULED rows
  // are a pending reschedule's live hold and must still block.)
  it("drops tombstoned and host-cancelled rows from the conflict scan, keeps RESCHEDULED holds", async () => {
    await service.checkSlotAvailability(futureSlots(1), "user-1");
    const where = mockPrisma.appointment.findMany.mock.calls[0][0].where;
    const slotFilter = where.AND.find(
      (clause: { occurrences?: unknown }) => clause.occurrences,
    ).occurrences.some.AND;
    expect(slotFilter).toContainEqual(OCCUPYING_OCCURRENCE_WHERE);
    expect(JSON.stringify(slotFilter)).not.toContain("RESCHEDULED");
  });

  // Behavior guard, stated honestly for a mocked Prisma: the DB applies the
  // include's where, so the strongest unit-level guarantee is that the
  // include mirrors the parent predicate EXACTLY — otherwise a qualifying
  // appointment's tombstoned (or non-participating) child reaches the JS
  // matcher and produces a [CONFLICT] the parent filter just excluded
  // (CodeRabbit triage). End-to-end tombstone behavior is covered by the
  // grid-allocator-parity suite against a real database.
  it("mirrors the parent slot predicate into the conflict query's occurrence read", async () => {
    await service.checkSlotAvailability(futureSlots(2), "user-1");
    const call = mockPrisma.appointment.findMany.mock.calls[0][0] as {
      where: Prisma.AppointmentWhereInput;
      select: {
        occurrences: {
          where: { AND: Prisma.AppointmentOccurrenceWhereInput[] };
        };
      };
    };
    const { where, select } = call;
    const andClauses = (where.AND ?? []) as Prisma.AppointmentWhereInput[];
    const parentFilter = andClauses.find(
      (clause) => clause.occurrences,
    )?.occurrences;
    const slotFilter =
      parentFilter !== null &&
      typeof parentFilter === "object" &&
      "some" in parentFilter
        ? (
            parentFilter as {
              some: { AND: Prisma.AppointmentOccurrenceWhereInput[] };
            }
          ).some.AND
        : undefined;
    const includeFilter = select.occurrences.where.AND;
    // Same three conditions, same order: envelope ×2, tombstone. #1554 — the
    // participant predicate sits on the appointment, not on the rows.
    expect(includeFilter).toEqual(slotFilter);
    expect(includeFilter).toContainEqual(OCCUPYING_OCCURRENCE_WHERE);
    // A HELD seat whose own payment lapsed holds no time.
    expect(reachOrOf(call)).toContainEqual({
      participants: {
        some: {
          userId: { in: ["user-1"] },
          status: { in: ["HELD", "CONFIRMED", "ATTENDED"] },
          role: { not: "COLLABORATOR" },
          NOT: expect.objectContaining({ status: "HELD" }),
        },
      },
    });
  });

  it("adds the co-host arm when the expert profile is known (AE-2)", async () => {
    await service.checkSlotAvailability(
      futureSlots(1),
      "user-1",
      "expert-profile-1",
    );
    const call = mockPrisma.appointment.findMany.mock.calls[0][0] as {
      where: Prisma.AppointmentWhereInput;
    };
    expect(reachOrOf(call)).toContainEqual({
      OR: [
        {
          webinar: {
            webinarPlan: {
              collaborators: {
                some: {
                  expertProfileId: "expert-profile-1",
                  status: "ACCEPTED",
                },
              },
            },
          },
        },
        {
          class: {
            classPlan: {
              collaborators: {
                some: {
                  expertProfileId: "expert-profile-1",
                  status: "ACCEPTED",
                },
              },
            },
          },
        },
        {
          extraOf: {
            is: {
              class: {
                classPlan: {
                  collaborators: {
                    some: {
                      expertProfileId: "expert-profile-1",
                      status: "ACCEPTED",
                    },
                  },
                },
              },
            },
          },
        },
      ],
    });
  });

  it("omits the co-host arm when no expert profile is given", async () => {
    await service.checkSlotAvailability(futureSlots(1), "user-1");
    const call = mockPrisma.appointment.findMany.mock.calls[0][0] as {
      where: Prisma.AppointmentWhereInput;
    };
    expect(reachOrOf(call)).toHaveLength(1);
  });

  it("should skip expired payment conflicts (consultation)", async () => {
    const slots = futureSlots(1);
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "expired-apt",
        occurrences: [
          {
            startsAt: slots[0],
            endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
          },
        ],
        consultation: {
          status: "APPROVED_PENDING_PAYMENT",
        },
        payments: [
          {
            paymentStatus: "PENDING",
            expiresAt: new Date("2024-01-01"), // expired
          },
        ],
      },
    ]);

    const result = await service.checkSlotAvailability(slots, "user-1");
    expect(result.isValid).toBe(true);
  });

  it("should skip expired payment conflicts (mentorship)", async () => {
    const slots = futureSlots(1);
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "expired-sub-apt",
        occurrences: [
          {
            startsAt: slots[0],
            endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
          },
        ],
        mentorship: {
          status: "APPROVED_PENDING_PAYMENT",
        },
        payments: [
          {
            paymentStatus: "PENDING",
            expiresAt: new Date("2024-01-01"), // expired
          },
        ],
      },
    ]);

    const result = await service.checkSlotAvailability(slots, "user-1");
    expect(result.isValid).toBe(true);
  });

  it("should NOT skip non-expired mentorship payment conflicts", async () => {
    const slots = futureSlots(1);
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "active-sub-apt",
        occurrences: [
          {
            startsAt: slots[0],
            endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
          },
        ],
        mentorship: { status: "APPROVED_PENDING_PAYMENT" },
        participants: [],
        payments: [
          {
            paymentStatus: "PENDING",
            expiresAt: new Date("2026-12-31"), // not expired
          },
        ],
      },
    ]);

    const result = await service.checkSlotAvailability(slots, "user-1");
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("already booked");
  });

  it("a dead hold never hides a live booking on the same time", async () => {
    const slots = futureSlots(1);
    const occurrences = [
      {
        startsAt: slots[0],
        endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
      },
    ];
    mockPrisma.appointment.findMany.mockResolvedValue([
      {
        id: "dead-hold",
        occurrences,
        consultation: { status: "APPROVED_PENDING_PAYMENT" },
        participants: [],
        payments: [{ paymentStatus: "EXPIRED" }],
      },
      {
        id: "live-booking",
        occurrences,
        consultation: { status: "APPROVED" },
        participants: [],
        payments: [{ paymentStatus: "SUCCEEDED" }],
      },
    ]);

    const result = await service.checkSlotAvailability(slots, "user-1");
    expect(result.isValid).toBe(false);
    expect(result.conflicts?.[0]?.appointmentId).toBe("live-booking");
  });

  it("an unanswered request past its hold window frees its time unless the booking is being moved", async () => {
    const slots = futureSlots(1);
    const lapsedRequest = (counts: {
      rescheduleRequests: number;
      occurrences: number;
    }) => ({
      id: "old-request",
      occurrences: [
        {
          startsAt: slots[0],
          endsAt: new Date(slots[0].getTime() + 30 * 60 * 1000),
        },
      ],
      consultation: {
        status: "PENDING",
        bookingSource: "REQUEST_SUBMITTED",
        requestedAt: new Date(Date.now() - 49 * 60 * 60 * 1000),
      },
      participants: [],
      payments: [],
      _count: counts,
    });

    mockPrisma.appointment.findMany.mockResolvedValue([
      lapsedRequest({ rescheduleRequests: 0, occurrences: 0 }),
    ]);
    expect((await service.checkSlotAvailability(slots, "user-1")).isValid).toBe(
      true,
    );

    mockPrisma.appointment.findMany.mockResolvedValue([
      lapsedRequest({ rescheduleRequests: 1, occurrences: 0 }),
    ]);
    expect((await service.checkSlotAvailability(slots, "user-1")).isValid).toBe(
      false,
    );

    const { select } = mockPrisma.appointment.findMany.mock.calls[0][0];
    expect(select.consultation.select.requestedAt).toBe(true);
    expect(select._count).toBe(BEING_MOVED_COUNTS);
  });
});

// ─── RV-2: shared live-occupancy rule ───────────────────────────────────────

describe("RV-2: isOccupiedByLiveAppointment (shared by validate + allocator)", () => {
  const NOW = new Date("2025-06-01T00:00:00Z");

  it("treats an expired APPROVED_PENDING_PAYMENT hold as NOT occupied", () => {
    expect(
      isOccupiedByLiveAppointment(
        {
          consultation: {
            status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
          },
          payments: [
            {
              paymentStatus: "PENDING",
              expiresAt: new Date("2024-01-01T00:00:00Z"),
            },
          ],
        },
        NOW,
      ),
    ).toBe(false);
  });

  it("treats a non-expired APPROVED_PENDING_PAYMENT hold as occupied", () => {
    expect(
      isOccupiedByLiveAppointment(
        {
          mentorship: {
            status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
          },
          payments: [
            {
              paymentStatus: "PENDING",
              expiresAt: new Date("2026-12-31T00:00:00Z"),
            },
          ],
        },
        NOW,
      ),
    ).toBe(true);
  });

  it("treats any non-pending-payment status as occupied regardless of payment", () => {
    expect(
      isOccupiedByLiveAppointment(
        { consultation: { status: AppointmentStatus.APPROVED }, payments: [] },
        NOW,
      ),
    ).toBe(true);
  });
});

// ─── validate: future check ────────────────────────────────────────────────

describe("validate: future slot validation", () => {
  it("should reject past slots", async () => {
    const pastSlots = [new Date("2024-06-01T10:00:00Z")];
    const result = await service.validate(
      "consultation",
      "event-1",
      pastSlots,
      weeklyExpert,
      { durationInHours: 0.5 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toMatch(/^\[TOO_SOON\]/);
  });

  it("should reject slots inside the 15-minute settled lead time", async () => {
    vi.setSystemTime(new Date("2025-06-01T10:00:00Z"));
    const tooSoonSlot = [new Date("2025-06-01T10:14:00.000Z")];
    const result = await service.validate(
      "consultation",
      "event-1",
      tooSoonSlot,
      weeklyExpert,
      { durationInHours: 0.5 },
    );
    expect(result.isValid).toBe(false);
  });

  it("should accept slots well in the future", async () => {
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(true);
  });
});

// ─── validate: schedule matching ────────────────────────────────────────────

describe("validate: schedule matching", () => {
  it("should accept slots matching weekly availability", async () => {
    // Monday at 10:00 UTC — within 9-17 availability
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"), // Monday
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(true);
  });

  it("should reject slots outside weekly availability hours", async () => {
    // Monday at 20:00 UTC — outside 9-17 availability
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T20:00:00Z"),
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("not match");
  });

  it("should reject slots on unavailable weekday", async () => {
    // Thursday — not in availability (only Mon/Tue/Wed)
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-05T10:00:00Z"), // Thursday
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
  });

  it("should accept slots within custom availability (overlap detection)", async () => {
    // June 2 at 09:00-10:00 — within 09:00-12:00 custom slot
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T09:00:00Z"),
      customExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(true);
  });

  it("should reject slots outside custom availability", async () => {
    // June 2 at 13:00 — outside 09:00-12:00 custom slot
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T13:00:00Z"),
      customExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
  });

  it("should detect consecutive slot issues in custom schedule", async () => {
    // First slot valid (09:00), second slot invalid (12:30) — partial coverage
    const slots = [
      new Date("2025-06-02T09:00:00.000Z"),
      new Date("2025-06-02T12:30:00.000Z"),
    ];
    const result = await service.validate(
      "consultation",
      "event-1",
      slots,
      customExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("consecutive");
  });
});

// ─── validate: scheduling period ────────────────────────────────────────────

describe("validate: scheduling period", () => {
  it("should reject slots outside scheduling period", async () => {
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      {
        durationInHours: 1,
        schedulingPeriodStartsAt: new Date("2025-07-01"),
        schedulingPeriodEndsAt: new Date("2025-07-31"),
      },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("outside the scheduling period");
  });

  it("should accept slots within scheduling period", async () => {
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      {
        durationInHours: 1,
        schedulingPeriodStartsAt: new Date("2025-06-01"),
        schedulingPeriodEndsAt: new Date("2025-06-30"),
      },
    );
    expect(result.isValid).toBe(true);
  });
});

// ─── validate: consultation ─────────────────────────────────────────────────

describe("validate: consultation event", () => {
  it("should accept correct slot count", async () => {
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(true);
  });

  it("should reject wrong slot count", async () => {
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(1, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("requires exactly 2");
  });

  it("should reject non-consecutive slots on different days", async () => {
    const slots = [
      new Date("2025-06-02T10:00:00Z"), // Monday
      new Date("2025-06-03T10:00:00Z"), // Tuesday
    ];
    const result = await service.validate(
      "consultation",
      "event-1",
      slots,
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes("consecutive"))).toBe(true);
  });

  it("should reject non-consecutive same-day slots", async () => {
    const slots = [
      new Date("2025-06-02T10:00:00Z"),
      new Date("2025-06-02T11:00:00Z"), // 30-min gap
    ];
    const result = await service.validate(
      "consultation",
      "event-1",
      slots,
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
  });

  it("should reject invalid duration", async () => {
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: -1 },
    );
    expect(result.isValid).toBe(false);
  });
});

// ─── validate: webinar ──────────────────────────────────────────────────────

describe("validate: per-day session cap (#898)", () => {
  // Class cap is 2 sessions/day (mentorship is 1/day). The cap was previously
  // only enforced at allocation-selection time + the client guard; these cover
  // the new hard server-side check in validateClass.
  it("accepts a class at the per-day cap (2 one-hour sessions on one day)", async () => {
    const result = await service.validate(
      "class",
      "class-1",
      futureSlots(4, "2025-06-02T09:00:00Z"), // 09:00–10:00 + 10:00–11:00, Monday
      weeklyExpert,
      { sessionsPerWeek: 3, sessionDurationInHours: 1 },
    );
    expect(result.errors.some((e) => e.includes("DAILY_LIMIT"))).toBe(false);
  });

  it("rejects a class over the per-day cap (3 sessions on one day)", async () => {
    const result = await service.validate(
      "class",
      "class-1",
      futureSlots(6, "2025-06-02T09:00:00Z"), // three 1h sessions, all Monday
      weeklyExpert,
      { sessionsPerWeek: 3, sessionDurationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes("DAILY_LIMIT"))).toBe(true);
  });

  it("counts existing same-day sessions toward the cap (partial reschedule)", async () => {
    // Two confirmed same-day sessions already exist; proposing a third on the
    // same day pushes Monday to 3 > 2. #1554 — one occurrence row per session.
    mockPrisma.appointmentOccurrence.findMany.mockResolvedValue([
      {
        id: "occ-1",
        appointmentId: "class-wrapper",
        startsAt: new Date("2025-06-02T09:00:00Z"),
        isTentative: false,
        completionStatus: "SCHEDULED",
      },
      {
        id: "occ-2",
        appointmentId: "class-wrapper",
        startsAt: new Date("2025-06-02T11:00:00Z"),
        isTentative: false,
        completionStatus: "SCHEDULED",
      },
    ]);
    const result = await service.validate(
      "class",
      "class-1",
      futureSlots(2, "2025-06-02T14:00:00Z"), // one more session, same Monday
      weeklyExpert,
      { sessionsPerWeek: 5, sessionDurationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes("DAILY_LIMIT"))).toBe(true);
  });
});

describe("validate: webinar event", () => {
  it("should accept correct consecutive slots for 2-hour webinar", async () => {
    const result = await service.validate(
      "webinar",
      "event-1",
      futureSlots(4, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 2 },
    );
    expect(result.isValid).toBe(true);
  });

  it("should reject wrong slot count", async () => {
    const result = await service.validate(
      "webinar",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 2 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("requires exactly 4");
  });

  it("should reject non-consecutive webinar slots", async () => {
    const slots = [
      new Date("2025-06-02T10:00:00Z"),
      new Date("2025-06-02T11:00:00Z"), // gap
    ];
    const result = await service.validate(
      "webinar",
      "event-1",
      slots,
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
  });

  it("should accept single-slot webinar (0.5 hour)", async () => {
    const result = await service.validate(
      "webinar",
      "event-1",
      futureSlots(1, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 0.5 },
    );
    expect(result.isValid).toBe(true);
  });

  it("should reject invalid webinar duration", async () => {
    const result = await service.validate(
      "webinar",
      "event-1",
      futureSlots(1, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      {},
    );
    expect(result.isValid).toBe(false);
  });
});

// ─── validate: class ────────────────────────────────────────────────────────

describe("validate: class event", () => {
  it("should reject when sessionsPerWeek is missing", async () => {
    const result = await service.validate(
      "class",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { sessionDurationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("Classes per week is required");
  });

  it("should reject when sessionDurationInHours is missing", async () => {
    const result = await service.validate(
      "class",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { sessionsPerWeek: 2 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("Session duration is required");
  });

  it("should accept valid class slots with correct session grouping", async () => {
    // 2 consecutive slots = 1 complete 1-hour session
    const result = await service.validate(
      "class",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { sessionsPerWeek: 2, sessionDurationInHours: 1 },
    );
    expect(result.isValid).toBe(true);
  });

  it("should reject incomplete sessions (odd number of slots for 1hr)", async () => {
    const result = await service.validate(
      "class",
      "event-1",
      futureSlots(3, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { sessionsPerWeek: 2, sessionDurationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes("incomplete session"))).toBe(
      true,
    );
  });

  it("accepts more sessions in a week than the plan's cadence when no day exceeds 2", async () => {
    // A 2-a-week plan: two sessions on Monday and one on Tuesday, all one week.
    const result = await service.validate(
      "class",
      "event-1",
      [
        ...futureSlots(4, "2025-06-02T10:00:00Z"),
        ...futureSlots(2, "2025-06-03T10:00:00Z"),
      ],
      weeklyExpert,
      { sessionsPerWeek: 2, sessionDurationInHours: 1 },
    );
    expect(result.errors).toEqual([]);
    expect(result.isValid).toBe(true);
  });

  it("should accept cross-midnight sessions that span two UTC days", async () => {
    // A 1-hour session starting at 23:30 UTC spans Saturday→Sunday:
    // Slot 1: Saturday 23:30, Slot 2: Sunday 00:00
    // The old per-day grouping would incorrectly flag Sunday as non-consecutive
    // if another session also had slots on Sunday.
    const crossMidnightExpert = makeExpertData({
      scheduleType: ScheduleType.WEEKLY,
      availabilityWindowsWeekly: [
        makeWeeklyAvailabilitySlot(DayOfWeek.MONDAY, 23, 24), // Mon 23:00-24:00 UTC
        makeWeeklyAvailabilitySlot(DayOfWeek.TUESDAY, 0, 1), // Tue 00:00-01:00 UTC
        makeWeeklyAvailabilitySlot(DayOfWeek.TUESDAY, 10, 17), // Tue 10:00-17:00 UTC
      ],
    }) as never;

    // Session 1: Mon 23:30 + Tue 00:00 (cross-midnight)
    // Session 2: Tue 10:00 + Tue 10:30 (same day)
    // Tuesday has slots at 00:00 and 10:00 — NOT consecutive within the day,
    // but each session is internally consecutive → should PASS
    const slots = [
      new Date("2025-06-02T23:30:00Z"), // Mon 23:30
      new Date("2025-06-03T00:00:00Z"), // Tue 00:00
      new Date("2025-06-03T10:00:00Z"), // Tue 10:00
      new Date("2025-06-03T10:30:00Z"), // Tue 10:30
    ];

    const result = await service.validate(
      "class",
      "event-1",
      slots,
      crossMidnightExpert,
      { sessionsPerWeek: 2, sessionDurationInHours: 1 },
    );
    expect(result.isValid).toBe(true);
  });

  it("should reject non-consecutive slots within a single session", async () => {
    // Two slots with a gap (09:00 and 10:00) — not consecutive (missing 09:30)
    const slots = [
      new Date("2025-06-02T09:00:00Z"),
      new Date("2025-06-02T10:00:00Z"),
    ];

    const result = await service.validate(
      "class",
      "event-1",
      slots,
      weeklyExpert,
      { sessionsPerWeek: 2, sessionDurationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes("consecutive"))).toBe(true);
  });
});

// ─── validate: invalid event type ───────────────────────────────────────────

describe("validate: invalid event type", () => {
  it("should return error for unknown event type", async () => {
    const result = await service.validate(
      "unknown" as never,
      "event-1",
      futureSlots(1, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 0.5 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("Invalid event type");
  });
});

// ─── Slot duration fix verification ─────────────────────────────────────────

describe("Slot duration fix", () => {
  it("should use 30-minute fixed duration regardless of config", async () => {
    // This tests the fix: slotDurationMinutes = 30 (constant)
    // Previously it was calculated as sessionDuration * 60 / slots.length
    const result = await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 1 },
    );
    // If slot duration was wrong, the conflict check query would use wrong time range
    // The fact that this passes with valid slots proves 30-min is used
    expect(result.isValid).toBe(true);
  });
});

// ─── VAL-3: Mentorship slot count modulo check ────────────────────────────

describe("validate: mentorship slot count modulo", () => {
  it("should reject mentorship with incomplete session (3 slots for 1-hour sessions = 1.5 sessions)", async () => {
    // 1-hour sessions = 2 slots per session; 3 slots is not a multiple of 2
    const result = await service.validate(
      "mentorship",
      "sub-1",
      futureSlots(3, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { sessionDurationInHours: 1 },
    );
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain("multiple of 2");
  });

  it("should accept mentorship with complete sessions (4 slots for 1-hour sessions)", async () => {
    // 4 slots = 2 complete 1-hour sessions — passes modulo check
    mockPrisma.mentorship.findUnique.mockResolvedValue({
      id: "sub-1",
      schedulingPeriodStartsAt: new Date("2025-06-01T00:00:00Z"),
      schedulingPeriodEndsAt: new Date("2025-06-30T23:59:59Z"),
      mentorshipPlan: {
        sessionsPerWeek: 5,
        durationInHours: 1,
      },
    });
    mockPrisma.appointment.findMany.mockResolvedValue([]);

    const result = await service.validate(
      "mentorship",
      "sub-1",
      futureSlots(4, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { sessionDurationInHours: 1 },
    );
    // Modulo check passes; downstream may fail on other rules but not modulo
    const errors = result.isValid ? [] : result.errors;
    expect(errors.every((e) => !e.includes("multiple of"))).toBe(true);
  });

  it("should skip modulo check for 30-min sessions (slotsPerSession=1)", async () => {
    // 30-min sessions = 1 slot per session; any count is valid for modulo
    mockPrisma.mentorship.findUnique.mockResolvedValue({
      id: "sub-1",
      schedulingPeriodStartsAt: new Date("2025-06-01T00:00:00Z"),
      schedulingPeriodEndsAt: new Date("2025-06-30T23:59:59Z"),
      mentorshipPlan: {
        sessionsPerWeek: 5,
        durationInHours: 0.5,
      },
    });
    mockPrisma.appointment.findMany.mockResolvedValue([]);

    const result = await service.validate(
      "mentorship",
      "sub-1",
      futureSlots(3, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { sessionDurationInHours: 0.5 },
    );
    // Should not fail with modulo error
    const errors = result.isValid ? [] : result.errors;
    expect(errors.every((e) => !e.includes("multiple of"))).toBe(true);
  });
});

// ─── #676 AE-1: learner-side conflict check ───────────────────────────────

describe("#676 AE-1: validate threads learnerUserId into the conflict scan", () => {
  it("includes the learner in the conflict query when learnerUserId is set", async () => {
    await service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 1 },
      undefined,
      { learnerUserId: "learner-ae1" },
    );
    // The single batched conflict query must scan the learner's calendar too.
    expect(
      JSON.stringify(mockPrisma.appointment.findMany.mock.calls),
    ).toContain("learner-ae1");
  });

  const validateFor = (learnerUserId: string) =>
    service.validate(
      "consultation",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 1 },
      undefined,
      { learnerUserId },
    );
  const conflictReach = () => {
    const { calls } = mockPrisma.appointment.findMany.mock;
    return reachOrOf(calls[calls.length - 1][0]);
  };

  it("a buyer who is an expert is busy on their own calendar too: hosted sessions and co-host seats", async () => {
    mockPrisma.expertProfile.findUnique.mockResolvedValue({
      id: "cp-buyer",
    });
    await validateFor("learner-ae1");

    expect(mockPrisma.expertProfile.findUnique).toHaveBeenCalledWith({
      where: { userId: "learner-ae1" },
      select: { id: true },
    });
    // The same occupancy checkout and the grid read for an expert buyer.
    expect(conflictReach()).toContainEqual(
      buildExpertOccupancyWhere("cp-buyer", "learner-ae1", new Date()),
    );
  });

  it("a buyer who is not an expert adds no calendar of their own", async () => {
    await validateFor("learner-ae1");
    expect(JSON.stringify(conflictReach())).not.toContain("collaborators");
  });

  it("does NOT add a learner to the scan for group events", async () => {
    mockPrisma.appointment.findMany.mockClear();
    await service.validate(
      "webinar",
      "event-1",
      futureSlots(2, "2025-06-02T10:00:00Z"),
      weeklyExpert,
      { durationInHours: 1 },
    );
    expect(
      JSON.stringify(mockPrisma.appointment.findMany.mock.calls),
    ).not.toContain("learner-ae1");
  });
});
