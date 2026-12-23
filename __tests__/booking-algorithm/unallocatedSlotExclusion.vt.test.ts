/**
 * @vitest-environment node
 */

/**
 * Unallocated Slot Exclusion & Occupancy Policy Tests
 *
 * Covers:
 * - buildOccupiedAppointmentFilter: generates OR clause for all 5 event types
 *   and for a draft webinar's or class's confirmed sessions
 * - Availability-with-allocation grid: excludes slots overlapping occupied
 *   appointments (the legacy /api/scheduling/unallocated routes are deleted)
 * - Range overlap detection: partial, full, and enclosing overlaps
 * - Pagination accuracy: totalUnallocated counts reflect post-filter results
 *
 * Verifies Part 1 Bugs 08, 09, 15, 20; Part 2 Bugs 05, 06
 */

import { describe, expect, it } from "vitest";
import {
  buildOccupiedAppointmentFilter,
  OCCUPIED_REQUEST_STATUSES,
  OCCUPIED_EVENT_STATUSES,
} from "@/utils/scheduling-engine/occupancyPolicy";
import { AppointmentStatus, TrialStatus } from "@prisma/client";

// ═══════════════════════════════════════════════════════════════════════════════
// buildOccupiedAppointmentFilter
// ═══════════════════════════════════════════════════════════════════════════════

describe("buildOccupiedAppointmentFilter", () => {
  // Consultation, subscription, webinar, class, a draft webinar and a draft class through their confirmed sessions, trial.
  it("should return 8 filter entries, the extra sessions seventh and the trial last", () => {
    const filters = buildOccupiedAppointmentFilter("cp-001");
    expect(filters).toHaveLength(8);
    expect(filters.at(-2)).toHaveProperty("extraOf");
    expect(filters.at(-1)).toHaveProperty("trial");
  });

  it("should return 8 filter entries without consultantProfileId", () => {
    const filters = buildOccupiedAppointmentFilter();
    expect(filters).toHaveLength(8);
  });

  it("should scope the draft webinar and class entries to the expert's plans and their confirmed sessions", () => {
    const confirmedSession = {
      some: expect.objectContaining({ isTentative: false, deletedAt: null }),
    };
    expect(buildOccupiedAppointmentFilter("cp-001").slice(4, 6)).toEqual([
      {
        webinar: {
          status: "DRAFT",
          webinarPlan: { expertProfileId: "cp-001" },
        },
        occurrences: confirmedSession,
      },
      {
        class: { status: "DRAFT", classPlan: { expertProfileId: "cp-001" } },
        occurrences: confirmedSession,
      },
    ]);
  });

  const occupyingTrial = expect.arrayContaining([
    TrialStatus.SCHEDULED,
    TrialStatus.AWAITING_PAYMENT,
  ]);

  it("should include consultation filter with correct statuses", () => {
    expect(buildOccupiedAppointmentFilter("cp-001")[0]).toMatchObject({
      consultation: {
        status: { in: OCCUPIED_REQUEST_STATUSES },
        consultationPlan: { expertProfileId: "cp-001" },
      },
    });
  });

  it("should include subscription filter with correct statuses", () => {
    expect(buildOccupiedAppointmentFilter("cp-001")[1]).toMatchObject({
      mentorship: {
        status: { in: OCCUPIED_REQUEST_STATUSES },
        mentorshipPlan: { expertProfileId: "cp-001" },
      },
    });
  });

  it("should include webinar filter with the occupied event statuses", () => {
    expect(buildOccupiedAppointmentFilter("cp-001")[2]).toMatchObject({
      webinar: {
        status: { in: [...OCCUPIED_EVENT_STATUSES] },
        webinarPlan: { expertProfileId: "cp-001" },
      },
    });
  });

  it("should include class filter with the occupied event statuses", () => {
    expect(buildOccupiedAppointmentFilter("cp-001")[3]).toMatchObject({
      class: {
        status: { in: [...OCCUPIED_EVENT_STATUSES] },
        classPlan: { expertProfileId: "cp-001" },
      },
    });
  });

  it("should include trial session filter for occupying statuses", () => {
    // AWAITING_PAYMENT occupies too: a paid trial holds its slot while the learner pays.
    expect(buildOccupiedAppointmentFilter("cp-001").at(-1)).toMatchObject({
      trial: {
        is: { expertProfileId: "cp-001", status: { in: occupyingTrial } },
      },
    });
  });

  it("should omit consultantProfileId scoping when not provided", () => {
    const [consultation] = buildOccupiedAppointmentFilter();
    expect(consultation).toMatchObject({
      consultation: { status: expect.anything() },
    });
    expect(consultation).not.toMatchObject({
      consultation: { consultationPlan: expect.anything() },
    });
  });

  it("should include trial filter without consultantProfileId when not provided", () => {
    const trial = buildOccupiedAppointmentFilter().at(-1);
    expect(trial).toMatchObject({
      trial: { is: { status: { in: occupyingTrial } } },
    });
    expect(trial).not.toMatchObject({
      trial: { is: { expertProfileId: expect.anything() } },
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// OCCUPIED_REQUEST_STATUSES
// ═══════════════════════════════════════════════════════════════════════════════

describe("OCCUPIED_REQUEST_STATUSES", () => {
  it("should include PENDING, APPROVED, APPROVED_PENDING_PAYMENT", () => {
    expect(OCCUPIED_REQUEST_STATUSES).toContain(AppointmentStatus.PENDING);
    expect(OCCUPIED_REQUEST_STATUSES).toContain(AppointmentStatus.APPROVED);
    expect(OCCUPIED_REQUEST_STATUSES).toContain(
      AppointmentStatus.APPROVED_PENDING_PAYMENT,
    );
  });

  it("should NOT include terminal statuses", () => {
    expect(OCCUPIED_REQUEST_STATUSES).not.toContain(
      AppointmentStatus.CANCELLED,
    );
    expect(OCCUPIED_REQUEST_STATUSES).not.toContain(AppointmentStatus.REJECTED);
    expect(OCCUPIED_REQUEST_STATUSES).not.toContain(
      AppointmentStatus.COMPLETED,
    );
    expect(OCCUPIED_REQUEST_STATUSES).not.toContain(AppointmentStatus.EXPIRED);
  });

  it("should have exactly 3 statuses", () => {
    expect(OCCUPIED_REQUEST_STATUSES).toHaveLength(3);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// OCCUPIED_EVENT_STATUSES
// ═══════════════════════════════════════════════════════════════════════════════

describe("OCCUPIED_EVENT_STATUSES", () => {
  it("is exactly SCHEDULED: a published event stays SCHEDULED until it completes", () => {
    expect(OCCUPIED_EVENT_STATUSES).toEqual(["SCHEDULED"]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Range Overlap Detection Logic
// ═══════════════════════════════════════════════════════════════════════════════

describe("Range overlap detection (logic used by weekly/custom routes)", () => {
  /**
   * The overlap predicate used in the routes:
   *   allocated.startsAt < slotEnd && allocated.endsAt > slotStart
   *
   * This correctly catches:
   * - Partial left overlap:  allocated [8:30-9:30] vs slot [9:00-10:00]
   * - Partial right overlap: allocated [9:30-10:30] vs slot [9:00-10:00]
   * - Full enclosing:        allocated [8:00-11:00] vs slot [9:00-10:00]
   * - Exact match:           allocated [9:00-10:00] vs slot [9:00-10:00]
   * - Contained:             allocated [9:15-9:45] vs slot [9:00-10:00]
   */

  function hasOverlap(
    allocatedStart: string,
    allocatedEnd: string,
    slotStart: string,
    slotEnd: string,
  ): boolean {
    return (
      new Date(allocatedStart) < new Date(slotEnd) &&
      new Date(allocatedEnd) > new Date(slotStart)
    );
  }

  it("should detect partial left overlap", () => {
    expect(
      hasOverlap(
        "2026-03-01T08:30:00Z",
        "2026-03-01T09:30:00Z",
        "2026-03-01T09:00:00Z",
        "2026-03-01T10:00:00Z",
      ),
    ).toBe(true);
  });

  it("should detect partial right overlap", () => {
    expect(
      hasOverlap(
        "2026-03-01T09:30:00Z",
        "2026-03-01T10:30:00Z",
        "2026-03-01T09:00:00Z",
        "2026-03-01T10:00:00Z",
      ),
    ).toBe(true);
  });

  it("should detect enclosing overlap (allocated fully contains slot)", () => {
    expect(
      hasOverlap(
        "2026-03-01T08:00:00Z",
        "2026-03-01T11:00:00Z",
        "2026-03-01T09:00:00Z",
        "2026-03-01T10:00:00Z",
      ),
    ).toBe(true);
  });

  it("should detect contained overlap (slot fully contains allocated)", () => {
    expect(
      hasOverlap(
        "2026-03-01T09:15:00Z",
        "2026-03-01T09:45:00Z",
        "2026-03-01T09:00:00Z",
        "2026-03-01T10:00:00Z",
      ),
    ).toBe(true);
  });

  it("should detect exact match", () => {
    expect(
      hasOverlap(
        "2026-03-01T09:00:00Z",
        "2026-03-01T10:00:00Z",
        "2026-03-01T09:00:00Z",
        "2026-03-01T10:00:00Z",
      ),
    ).toBe(true);
  });

  it("should NOT detect adjacent slots (end === start)", () => {
    // Adjacent: allocated ends exactly when slot starts — no real conflict
    expect(
      hasOverlap(
        "2026-03-01T08:00:00Z",
        "2026-03-01T09:00:00Z",
        "2026-03-01T09:00:00Z",
        "2026-03-01T10:00:00Z",
      ),
    ).toBe(false);
  });

  it("should NOT detect non-overlapping slots", () => {
    expect(
      hasOverlap(
        "2026-03-01T06:00:00Z",
        "2026-03-01T07:00:00Z",
        "2026-03-01T09:00:00Z",
        "2026-03-01T10:00:00Z",
      ),
    ).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Weekly/Custom Route — Slot Filtering Logic
// ═══════════════════════════════════════════════════════════════════════════════

describe("Unallocated slot filtering (in-memory logic)", () => {
  /**
   * Tests the in-memory filtering approach used by both weekly and custom routes:
   * 1. Fetch ALL availability slots
   * 2. Fetch ALL occupied appointments via buildOccupiedAppointmentFilter
   * 3. Filter out availability slots that overlap any occupied appointment slot
   * 4. Paginate the FILTERED results
   */

  it("should filter out availability slot that overlaps an appointment", () => {
    const allocatedSlots = [
      {
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T11:00:00Z"),
      },
    ];

    const availabilitySlots = [
      {
        id: "avail-1",
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T11:00:00Z"),
      },
      {
        id: "avail-2",
        startsAt: new Date("2026-03-04T10:00:00Z"),
        endsAt: new Date("2026-03-04T11:00:00Z"),
      },
    ];

    const unallocated = availabilitySlots.filter((slot) => {
      const overlap = allocatedSlots.some(
        (a) => a.startsAt < slot.endsAt && a.endsAt > slot.startsAt,
      );
      return !overlap;
    });

    expect(unallocated).toHaveLength(1);
    expect(unallocated[0].id).toBe("avail-2");
  });

  it("should keep all slots when no appointments overlap", () => {
    const allocatedSlots: { startsAt: Date; endsAt: Date }[] = [];

    const availabilitySlots = [
      {
        id: "avail-1",
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T11:00:00Z"),
      },
      {
        id: "avail-2",
        startsAt: new Date("2026-03-04T10:00:00Z"),
        endsAt: new Date("2026-03-04T11:00:00Z"),
      },
    ];

    const unallocated = availabilitySlots.filter((slot) => {
      const overlap = allocatedSlots.some(
        (a) => a.startsAt < slot.endsAt && a.endsAt > slot.startsAt,
      );
      return !overlap;
    });

    expect(unallocated).toHaveLength(2);
  });

  it("should filter out all slots when fully occupied", () => {
    const allocatedSlots = [
      {
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T11:00:00Z"),
      },
      {
        startsAt: new Date("2026-03-04T10:00:00Z"),
        endsAt: new Date("2026-03-04T11:00:00Z"),
      },
    ];

    const availabilitySlots = [
      {
        id: "avail-1",
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T11:00:00Z"),
      },
      {
        id: "avail-2",
        startsAt: new Date("2026-03-04T10:00:00Z"),
        endsAt: new Date("2026-03-04T11:00:00Z"),
      },
    ];

    const unallocated = availabilitySlots.filter((slot) => {
      const overlap = allocatedSlots.some(
        (a) => a.startsAt < slot.endsAt && a.endsAt > slot.startsAt,
      );
      return !overlap;
    });

    expect(unallocated).toHaveLength(0);
  });

  it("should handle enclosing appointment that covers multiple availability slots", () => {
    // One big appointment: 9:00-12:00 covers two availability slots
    const allocatedSlots = [
      {
        startsAt: new Date("2026-03-03T09:00:00Z"),
        endsAt: new Date("2026-03-03T12:00:00Z"),
      },
    ];

    const availabilitySlots = [
      {
        id: "avail-1",
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T10:30:00Z"),
      },
      {
        id: "avail-2",
        startsAt: new Date("2026-03-03T11:00:00Z"),
        endsAt: new Date("2026-03-03T11:30:00Z"),
      },
      {
        id: "avail-3",
        startsAt: new Date("2026-03-03T14:00:00Z"),
        endsAt: new Date("2026-03-03T15:00:00Z"),
      },
    ];

    const unallocated = availabilitySlots.filter((slot) => {
      const overlap = allocatedSlots.some(
        (a) => a.startsAt < slot.endsAt && a.endsAt > slot.startsAt,
      );
      return !overlap;
    });

    expect(unallocated).toHaveLength(1);
    expect(unallocated[0].id).toBe("avail-3");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Pagination accuracy
// ═══════════════════════════════════════════════════════════════════════════════

describe("Pagination after filtering", () => {
  it("should paginate correctly after filtering out occupied slots", () => {
    // 5 availability slots, 2 occupied → 3 unallocated
    const allocatedSlots = [
      {
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T10:30:00Z"),
      },
      {
        startsAt: new Date("2026-03-05T10:00:00Z"),
        endsAt: new Date("2026-03-05T10:30:00Z"),
      },
    ];

    const allSlots = [
      {
        id: "s1",
        startsAt: new Date("2026-03-03T10:00:00Z"),
        endsAt: new Date("2026-03-03T10:30:00Z"),
      },
      {
        id: "s2",
        startsAt: new Date("2026-03-04T10:00:00Z"),
        endsAt: new Date("2026-03-04T10:30:00Z"),
      },
      {
        id: "s3",
        startsAt: new Date("2026-03-05T10:00:00Z"),
        endsAt: new Date("2026-03-05T10:30:00Z"),
      },
      {
        id: "s4",
        startsAt: new Date("2026-03-06T10:00:00Z"),
        endsAt: new Date("2026-03-06T10:30:00Z"),
      },
      {
        id: "s5",
        startsAt: new Date("2026-03-07T10:00:00Z"),
        endsAt: new Date("2026-03-07T10:30:00Z"),
      },
    ];

    const allUnallocated = allSlots.filter((slot) => {
      const overlap = allocatedSlots.some(
        (a) => a.startsAt < slot.endsAt && a.endsAt > slot.startsAt,
      );
      return !overlap;
    });

    const page = 1;
    const limit = 2;

    const totalConfigured = allSlots.length;
    const totalUnallocated = allUnallocated.length;
    const paginatedSlots = allUnallocated.slice(
      (page - 1) * limit,
      page * limit,
    );
    const totalPages = Math.ceil(totalUnallocated / limit);

    expect(totalConfigured).toBe(5);
    expect(totalUnallocated).toBe(3);
    expect(paginatedSlots).toHaveLength(2);
    expect(totalPages).toBe(2);
    expect(paginatedSlots[0].id).toBe("s2");
    expect(paginatedSlots[1].id).toBe("s4");
  });

  it("should return empty page when offset exceeds unallocated count", () => {
    const allUnallocated = [{ id: "s1" }, { id: "s2" }];
    const page = 3;
    const limit = 2;

    const paginatedSlots = allUnallocated.slice(
      (page - 1) * limit,
      page * limit,
    );

    expect(paginatedSlots).toHaveLength(0);
  });

  it("should return all unallocated slots when limit exceeds count", () => {
    const allUnallocated = [{ id: "s1" }, { id: "s2" }];
    const page = 1;
    const limit = 10;

    const paginatedSlots = allUnallocated.slice(
      (page - 1) * limit,
      page * limit,
    );

    expect(paginatedSlots).toHaveLength(2);
  });
});
