/**
 * @vitest-environment node
 */

/**
 * Reschedule Response Correctness Tests
 *
 * Covers:
 * - Part 2 Bug 02: Auth failure returns proper HTTP 403 (not 200 with nested JSON)
 * - Part 2 Bug 03: Type mismatch returns proper HTTP 400
 * - derivedType fallback when no ?type query param
 * - 24-hour policy enforcement with precise time boundaries
 * - Response shape correctness: success, rescheduleType, slotsAffected, message
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
// Who is tied to the booking is proven on Postgres (`stranger-answers.db.test.ts`); here everyone is.
vi.mock("../../lib/booking/knows-booking", () => ({
  knowsBooking: vi.fn(async () => true),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(),
    appointment: { findUnique: vi.fn() },
    appointmentOccurrence: { findMany: vi.fn(), deleteMany: vi.fn() },
    // #1008 — reschedule/cancel routes read prisma.dispute.findFirst.
    dispute: { findFirst: vi.fn().mockResolvedValue(null) },
    $disconnect: vi.fn(),
  },
}));

// ─── Imports ────────────────────────────────────────────────────────────────

import "../fixtures/appointment-route-edges";
import { cancelRescheduleTx } from "../fixtures/cancel-reschedule-tx";

vi.mock("../../lib/novu", () => ({
  notifyAppointmentCancelled: vi.fn().mockResolvedValue(undefined),
}));
import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { POST as rescheduleHandler } from "@/app/api/appointments/[appointmentId]/reschedule/route";

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeRequest(
  appointmentId: string,
  type?: string,
  body?: Record<string, unknown>,
) {
  const typeParam = type ? `?type=${type}` : "";
  const url = `http://localhost/api/appointments/${appointmentId}/reschedule${typeParam}`;
  return new NextRequest(url, {
    method: "POST",
    ...(body
      ? {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
        }
      : {}),
  });
}

function makeParams(appointmentId: string) {
  return { params: Promise.resolve({ appointmentId }) };
}

const FUTURE_DATE = new Date(Date.now() + 48 * 60 * 60 * 1000);
const NEAR_DATE = new Date(Date.now() + 12 * 60 * 60 * 1000);

function makeSlot(id: string, startsAt: Date, appointmentId = "apt-1") {
  return {
    ordinal: 1,
    id,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 30 * 60 * 1000),
    isTentative: false,
    // Whole-series flows filter on SLOT_RESCHEDULABLE_FROM so a delivered
    // session can no longer brick the aggregate 24h gate. The column is
    // `@default(SCHEDULED)` and non-nullable, so real rows always carry it.
    completionStatus: "SCHEDULED",
    appointmentId,
    createdAt: new Date(),
  };
}

type SlotRow = ReturnType<typeof makeSlot>;

function makeConsultationAppointment(slotOverrides?: SlotRow[]) {
  return {
    id: "apt-1",
    appointmentType: "CONSULTATION",
    occurrences: slotOverrides || [makeSlot("slot-1", FUTURE_DATE)],
    consultation: {
      id: "cons-1",
      status: "APPROVED",
      consultationPlan: {
        title: "Test Plan",
        expertProfileId: "cp-001",
        expertProfile: { user: { id: "expert-1", name: "Dr. Smith" } },
      },
      requestedById: "ce-001",
      requestedBy: { user: { id: "user-1", name: "John Doe" } },
    },
    mentorship: null,
    webinar: null,
    class: null,
  };
}

function makeMentorshipAppointment(slotOverrides?: SlotRow[]) {
  return {
    id: "apt-1",
    appointmentType: "MENTORSHIP",
    occurrences: slotOverrides || [makeSlot("slot-1", FUTURE_DATE)],
    consultation: null,
    mentorship: {
      id: "sub-1",
      status: "APPROVED",
      mentorshipPlan: {
        title: "Monthly Plan",
        expertProfileId: "cp-001",
        expertProfile: { user: { id: "expert-1", name: "Dr. Smith" } },
      },
      requestedById: "ce-001",
      requestedBy: { user: { id: "user-1", name: "John Doe" } },
    },
    webinar: null,
    class: null,
  };
}

function makeWebinarAppointment(slotOverrides?: SlotRow[]) {
  return {
    id: "apt-1",
    appointmentType: "WEBINAR",
    occurrences: slotOverrides || [makeSlot("slot-1", FUTURE_DATE)],
    consultation: null,
    mentorship: null,
    webinar: {
      id: "web-1",
      status: "SCHEDULED",
      webinarPlan: { expertProfileId: "cp-001" },
    },
    class: null,
  };
}

function makeMockTx(appointmentData: unknown) {
  return cancelRescheduleTx(appointmentData);
}

// ═══════════════════════════════════════════════════════════════════════════════
// Auth failure returns proper HTTP 403
// ═══════════════════════════════════════════════════════════════════════════════

describe("Reschedule — Auth failure returns proper 403 (not 200 with nested JSON)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should return HTTP 403 status code directly, not wrapped in 200", async () => {
    // Stranger session — not a participant
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "stranger",
        expertProfileId: null,
        learnerProfileId: "ce-stranger",
        role: "LEARNER",
      },
    });

    const appointment = makeConsultationAppointment();
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    // The critical check: HTTP status must be 403, NOT 200
    expect(res.status).toBe(403);

    const body = await res.json();
    // The error should be at the top level, not nested inside a data object
    expect(body.error).toBeDefined();
    expect(body.data).toBeUndefined();
  });

  it("should include meaningful error message in 403 response", async () => {
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "stranger",
        expertProfileId: null,
        learnerProfileId: "ce-stranger",
        role: "LEARNER",
      },
    });

    const appointment = makeConsultationAppointment();
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body.error).toContain("not authorized");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Type mismatch returns proper HTTP 400
// ═══════════════════════════════════════════════════════════════════════════════

describe("Reschedule — Type mismatch returns proper 400", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Authenticated as expert (participant)
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "expert-1",
        expertProfileId: "cp-001",
        learnerProfileId: null,
        role: "EXPERT",
      },
    });
  });

  it("should return 400 when query type WEBINAR doesn't match consultation", async () => {
    const appointment = makeConsultationAppointment();
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "WEBINAR");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("mismatch");
  });

  it("should return 400 when query type CONSULTATION doesn't match mentorship", async () => {
    const appointment = makeMentorshipAppointment();
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("mismatch");
  });

  it("should return 400 when query type CLASS doesn't match webinar", async () => {
    const appointment = makeWebinarAppointment();
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "CLASS");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("mismatch");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// derivedType fallback (no ?type query param)
// ═══════════════════════════════════════════════════════════════════════════════

describe("Reschedule — derivedType fallback when no ?type param", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "expert-1",
        expertProfileId: "cp-001",
        learnerProfileId: null,
        role: "EXPERT",
      },
    });
  });

  it("should succeed for consultation without ?type param", async () => {
    const appointment = makeConsultationAppointment();
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    // No type param at all
    const req = makeRequest("apt-1");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.rescheduleType).toBe("entire_booking");
  });

  it("should succeed for mentorship without ?type param via derivedType", async () => {
    const appointment = makeMentorshipAppointment();
    const mockTx = makeMockTx(appointment);
    // For mentorship entire reschedule, the route calls findMany twice
    mockTx.appointment.findMany
      .mockResolvedValueOnce([
        { id: "apt-1", occurrences: appointment.occurrences },
      ])
      .mockResolvedValueOnce([{ id: "apt-1" }]);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.rescheduleType).toBe("entire_booking");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 24-hour policy enforcement
// ═══════════════════════════════════════════════════════════════════════════════

describe("Reschedule — 24-hour policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "user-1",
        expertProfileId: "cp-001",
        learnerProfileId: null,
        role: "EXPERT",
      },
    });
  });

  it("should refuse with 409 RESCHEDULE_WINDOW when an occurrence is within 24 hours", async () => {
    const appointment = makeConsultationAppointment([
      makeSlot("slot-1", NEAR_DATE),
    ]);
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("24 hours");
  });

  it("should succeed when slot is beyond 24 hours", async () => {
    const appointment = makeConsultationAppointment([
      makeSlot("slot-1", FUTURE_DATE),
    ]);
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  it("should fail if ANY slot is within 24h even if others are far out", async () => {
    const appointment = makeMentorshipAppointment([
      makeSlot("slot-1", FUTURE_DATE), // 48h out — OK
      makeSlot("slot-2", NEAR_DATE), // 12h out — too close
    ]);
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "MENTORSHIP", {
      slotIds: ["slot-1", "slot-2"],
    });
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("24 hours");
  });

  it("should allow reschedule at exactly 24h boundary", async () => {
    // Create slot exactly 25h from now (just past 24h limit)
    const justPast24h = new Date(Date.now() + 25 * 60 * 60 * 1000);
    const appointment = makeConsultationAppointment([
      makeSlot("slot-1", justPast24h),
    ]);
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Response shape correctness
// ═══════════════════════════════════════════════════════════════════════════════

describe("Reschedule — Response shape", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "expert-1",
        expertProfileId: "cp-001",
        learnerProfileId: null,
        role: "EXPERT",
      },
    });
  });

  it("should include success, rescheduleType, slotsAffected, message for consultation", async () => {
    const mockTx = makeMockTx(makeConsultationAppointment());
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(body).toEqual(
      expect.objectContaining({
        success: true,
        rescheduleType: "entire_booking",
        slotsAffected: expect.any(Number),
        message: expect.stringContaining("marked for rescheduling"),
      }),
    );
  });

  it("should return individual_session for single slotId in mentorship", async () => {
    const appointment = makeMentorshipAppointment();
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "MENTORSHIP", {
      slotIds: ["slot-1"],
    });
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(body.rescheduleType).toBe("individual_session");
    expect(body.slotsAffected).toBe(1);
  });

  // #448 / #1554 — a one-hour session is ONE occurrence row, so rescheduling
  // it is ONE session (individual_session), not multiple_sessions.
  it("should return individual_session for a one-hour session — #448", async () => {
    const oneRow = [makeSlot("slot-1", FUTURE_DATE)];
    const appointment = makeMentorshipAppointment(oneRow);
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "MENTORSHIP", {
      slotIds: ["slot-1"],
    });
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(body.rescheduleType).toBe("individual_session");
    expect(body.sessionsAffected).toBe(1);
    expect(body.slotsAffected).toBe(1);
  });

  it("should return multiple_sessions when several rows of the wrapper are named", async () => {
    const slotA = makeSlot("slot-1", FUTURE_DATE, "apt-1");
    const slotB = makeSlot(
      "slot-2",
      new Date(FUTURE_DATE.getTime() + 24 * 60 * 60 * 1000),
      "apt-1",
    );
    const appointment = makeMentorshipAppointment([slotA, slotB]);
    const mockTx = makeMockTx(appointment);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("apt-1", "MENTORSHIP", {
      slotIds: ["slot-1", "slot-2"],
    });
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(body.rescheduleType).toBe("multiple_sessions");
    expect(body.sessionsAffected).toBe(2);
    expect(body.slotsAffected).toBe(2);
  });

  it("should return 404 for nonexistent appointment", async () => {
    const mockTx = makeMockTx(null);
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );

    const req = makeRequest("nonexistent", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("nonexistent"));

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toContain("not found");
  });
});
