/**
 * @vitest-environment node
 */

/**
 * Comprehensive tests for Reschedule, Cancel, and Cleanup functionality
 *
 * Covers:
 * - RescheduleErrors: custom error class behavior and message formatting
 * - CancelAppointmentSchema: Zod validation for cancellation input
 * - Reschedule API route: authentication, 24-hour policy, slot marking, status updates
 * - Cancel API route: authentication, cancellation data, slot/appointment deletion, notifications
 * - Cleanup tentative slots: stale slot detection, deletion, and error handling
 *
 * Uses node environment (not jsdom) because route handlers import next/server
 * which requires the Web API Request/Response globals.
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
// Who is tied to the booking is proven on Postgres (`stranger-answers.db.test.ts`); here everyone is.
vi.mock("../../lib/booking/knows-booking", () => ({
  knowsBooking: vi.fn(async () => true),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(),
    // #1006 — cancel resolves the refund facts across the WHOLE booking, so it
    // reads every appointment of the parent request, not just the one it was
    // handed. Default to none: the refund path is exercised in its own suites.
    appointment: {
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      // #1554 — the refund context reads the one wrapper; none here.
      findFirst: vi.fn().mockResolvedValue(null),
    },
    // #1003 — group-event cancel reads the attendee roster off the payments so
    // it can notify them. Default to an empty event.
    payment: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // #1780 R-3 — free seats are read off the participant rows as well.
    appointmentParticipant: { findMany: vi.fn().mockResolvedValue([]) },
    // #1580 C-P1-5 — group-event cancel and reschedule read the ACCEPTED
    // collaborators for the recipient list. Default to none.
    collaborator: { findMany: vi.fn().mockResolvedValue([]) },
    appointmentOccurrence: {
      findMany: vi.fn(),
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
    },
    bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
    // #1008 — the cancel/reschedule routes call hasActiveDisputeForAppointment,
    // which reads prisma.dispute.findFirst. Default to no live dispute.
    dispute: { findFirst: vi.fn().mockResolvedValue(null) },
    // A repeated cancel reads back what the first click committed.
    consultation: { findUnique: vi.fn().mockResolvedValue(null) },
    // No earlier run of the same request left one behind.
    rescheduleRequest: { findUnique: vi.fn().mockResolvedValue(null) },
    // The Idempotency-Key store, in memory: the unique index answers P2002.
    idempotencyRecord: (() => {
      const rows = new Map<string, Record<string, unknown>>();
      const keyOf = (w: {
        scope_key_userId: { scope: string; key: string; userId: string };
      }) =>
        `${w.scope_key_userId.scope}|${w.scope_key_userId.key}|${w.scope_key_userId.userId}`;
      return {
        rows,
        create: vi.fn(async ({ data }: { data: Record<string, string> }) => {
          const k = `${data.scope}|${data.key}|${data.userId}`;
          if (rows.has(k))
            throw Object.assign(new Error("dup"), { code: "P2002" });
          rows.set(k, { ...data, completedAt: null });
          return rows.get(k);
        }),
        findUnique: vi.fn(
          async ({ where }: { where: Parameters<typeof keyOf>[0] }) =>
            rows.get(keyOf(where)) ?? null,
        ),
        // Completion and release address the claim by its flat identity.
        updateMany: vi.fn(
          async ({
            where,
            data,
          }: {
            where: Record<string, string>;
            data: Record<string, unknown>;
          }) => {
            const k = `${where.scope}|${where.key}|${where.userId}`;
            if (!rows.has(k)) return { count: 0 };
            rows.set(k, { ...rows.get(k), ...data });
            return { count: 1 };
          },
        ),
        deleteMany: vi.fn(async function ({
          where,
        }: {
          where: Record<string, string>;
        }) {
          return {
            count: rows.delete(`${where.scope}|${where.key}|${where.userId}`)
              ? 1
              : 0,
          };
        }),
      };
    })(),
    $disconnect: vi.fn(),
  },
}));

// The sweep's lease is covered by the with-cron-lock suite; run the core unlocked here.
vi.mock("../../lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: undefined,
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));

// #776 §C — whole-event (class/webinar) cancel refunds are exercised in their
// own suite; here the cancel route just needs a benign summary back.
vi.mock("../../lib/payments/operations/event-refunds", () => ({
  // #1780 D-5 — the per-seat ledgers read before the cancel transaction.
  classSeriesLedgers: vi.fn().mockResolvedValue(new Map()),
  stampWholeEventRefundsOwed: vi.fn().mockResolvedValue(new Map()),
  refundWholeEventPayments: vi.fn().mockResolvedValue({
    refundsIssued: 0,
    refundedPaise: 0,
    childRefundIds: [],
    failures: [],
  }),
}));

const seatGeneration = vi.hoisted(() => new Date("2030-01-01T00:02:00Z"));
vi.mock("../../lib/stream/access-revocation", () => ({
  persistSeatRevocationInTx: vi.fn(async () => seatGeneration),
  revokeEndedSeatAccess: vi.fn().mockResolvedValue(undefined),
  fenceSeatGrants: vi.fn().mockResolvedValue({ verified: true, lost: [] }),
}));

// ─── Imports ────────────────────────────────────────────────────────────────

import "../fixtures/appointment-route-edges";
import { cancelRescheduleTx } from "../fixtures/cancel-reschedule-tx";

vi.mock("../../lib/email/senders/booking", async () =>
  (
    await vi.importActual<typeof import("../fixtures/no-cancel-emails")>(
      "../fixtures/no-cancel-emails",
    )
  ).noCancelEmails(),
);
vi.mock("../../lib/novu", () => ({
  notifyAppointmentCancelled: vi.fn().mockResolvedValue(undefined),
}));
const mockReportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: (...args: unknown[]) => mockReportSentryError(...args),
}));
import type { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { notifyAppointmentCancelled } from "@/lib/novu";
import {
  persistSeatRevocationInTx,
  revokeEndedSeatAccess,
} from "@/lib/stream/access-revocation";
import { POST as rescheduleHandler } from "@/app/api/appointments/[appointmentId]/reschedule/route";
import { POST as cancelHandler } from "@/app/api/appointments/[appointmentId]/cancel/route";
import {
  ReschedulePolicyError,
  AppointmentNotFoundError,
} from "@/utils/errors/RescheduleErrors";
import { CancelAppointmentSchema } from "@/schemas/appointments";
import { Refusal } from "@/lib/errors/refusal";
import { RequestBudgetSpentError } from "@/lib/api/request-budget";
import {
  renewAppointmentLock,
  withEventCheckoutLock,
} from "@/utils/appointmentlock";
import { cleanupTentativeOccurrences } from "../../scripts/appointments/cleanup-tentative-occurrences";

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Create a Request for the reschedule endpoint */
function makeRescheduleRequest(
  appointmentId: string,
  type: string,
  body?: Record<string, unknown>,
) {
  const url = `http://localhost/api/appointments/${appointmentId}/reschedule?type=${type}`;
  return new Request(url, {
    method: "POST",
    ...(body
      ? {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
        }
      : {}),
  }) as unknown as NextRequest;
}

/** Create a Request for the cancel endpoint */
function makeCancelRequest(
  appointmentId: string,
  body?: Record<string, unknown>,
) {
  const url = `http://localhost/api/appointments/${appointmentId}/cancel`;
  return new Request(url, {
    method: "POST",
    ...(body
      ? {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
        }
      : {}),
  }) as unknown as NextRequest;
}

/** Create params promise (Next.js 15 async params pattern) */
function makeParams(appointmentId: string) {
  return { params: Promise.resolve({ appointmentId }) };
}

// ─── Time Constants ─────────────────────────────────────────────────────────

const FUTURE_DATE = new Date(Date.now() + 48 * 60 * 60 * 1000); // 48h ahead
const NEAR_DATE = new Date(Date.now() + 12 * 60 * 60 * 1000); // 12h ahead

// ─── Deadlock Victim ────────────────────────────────────────────────────────

/** The first commit loses a deadlock; `renewals` are the locks each attempt must renew before it. */
async function expectRenewedBeforeEachAttempt(
  run: () => Promise<Response>,
  renewals: Mock[],
) {
  const transaction = prisma.$transaction as Mock;
  transaction.mockRejectedValueOnce(new Error("40P01: deadlock detected"));

  expect((await run()).status).toBe(200);

  const [first, second] = transaction.mock.invocationCallOrder;
  for (const renewal of renewals) {
    const [before, between] = renewal.mock.invocationCallOrder;
    expect(before).toBeLessThan(first);
    expect(between).toBeGreaterThan(first);
    expect(between).toBeLessThan(second);
  }
}

// ─── Slot & Appointment Factories ───────────────────────────────────────────

function makeSlot(
  id: string,
  startsAt: Date,
  overrides: Record<string, unknown> = {},
) {
  return {
    ordinal: 1,
    id,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 30 * 60 * 1000),
    isTentative: false,
    // `@default(SCHEDULED)`, non-nullable. Whole-series flows filter on
    // SLOT_RESCHEDULABLE_FROM so a delivered session cannot brick the
    // aggregate 24h gate; an unset fixture reads as not-live.
    completionStatus: "SCHEDULED",
    appointmentId: "apt-1",
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function makeConsultationAppointment(overrides: Record<string, unknown> = {}) {
  return {
    id: "apt-1",
    appointmentType: "CONSULTATION",
    occurrences: [
      makeSlot("slot-1", FUTURE_DATE),
      makeSlot("slot-2", new Date(FUTURE_DATE.getTime() + 30 * 60 * 1000)),
    ],
    consultation: {
      id: "cons-1",
      status: "APPROVED",
      requestedById: "ce-1",
      consultationPlan: {
        title: "Test Plan",
        expertProfileId: "cp-1",
        expertProfile: {
          user: { id: "expert-1", name: "Dr. Smith" },
        },
      },
      requestedBy: {
        user: { id: "user-1", name: "John Doe" },
      },
    },
    mentorship: null,
    webinar: null,
    class: null,
    ...overrides,
  };
}

function makeMentorshipAppointment(overrides: Record<string, unknown> = {}) {
  return {
    id: "apt-1",
    appointmentType: "MENTORSHIP",
    occurrences: [
      makeSlot("slot-1", FUTURE_DATE),
      makeSlot("slot-2", new Date(FUTURE_DATE.getTime() + 30 * 60 * 1000)),
    ],
    consultation: null,
    mentorship: {
      id: "sub-1",
      status: "APPROVED",
      requestedById: "ce-1",
      mentorshipPlan: {
        title: "Monthly Plan",
        expertProfileId: "cp-1",
        expertProfile: {
          user: { id: "expert-1", name: "Dr. Smith" },
        },
      },
      requestedBy: {
        user: { id: "user-1", name: "John Doe" },
      },
    },
    webinar: null,
    class: null,
    ...overrides,
  };
}

function makeWebinarAppointment(overrides: Record<string, unknown> = {}) {
  return {
    id: "apt-1",
    appointmentType: "WEBINAR",
    occurrences: [makeSlot("slot-1", FUTURE_DATE)],
    consultation: null,
    mentorship: null,
    webinar: {
      id: "web-1",
      status: "SCHEDULED",
      webinarPlan: { expertProfileId: "cp-1" },
    },
    class: null,
    ...overrides,
  };
}

function makeClassAppointment(overrides: Record<string, unknown> = {}) {
  return {
    id: "apt-1",
    appointmentType: "CLASS",
    occurrences: [makeSlot("slot-1", FUTURE_DATE)],
    consultation: null,
    mentorship: null,
    webinar: null,
    class: {
      id: "cls-1",
      status: "SCHEDULED",
      classPlan: { expertProfileId: "cp-1" },
    },
    ...overrides,
  };
}

// ─── Mock Transaction Factory ───────────────────────────────────────────────

function makeMockTx() {
  return cancelRescheduleTx();
}

// ─── Request Clock ──────────────────────────────────────────────────────────

let restoreClock: (() => void) | null = null;
afterEach(() => {
  restoreClock?.();
  restoreClock = null;
});

/** `Date.now()` answers `clock.now` until the test ends; it starts at the real time. */
function requestClock() {
  const startedAt = Date.now();
  const clock = { startedAt, now: startedAt };
  const spy = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  restoreClock = () => spy.mockRestore();
  return clock;
}

/** The session read takes `ms` of the request's 22 s. */
function sessionReadTakes(clock: { now: number }, ms: number) {
  (getSession as Mock).mockImplementation(async () => {
    clock.now += ms;
    return {
      user: {
        id: "user-1",
        name: "John Doe",
        learnerProfileId: "ce-1",
        expertProfileId: "cp-1",
      },
    };
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// RescheduleErrors
// ═══════════════════════════════════════════════════════════════════════════════

describe("RescheduleErrors", () => {
  describe("ReschedulePolicyError", () => {
    it("should format message with minimum hours required", () => {
      const err = new ReschedulePolicyError(12.7, 24);
      expect(err.message).toContain("24 hours");
      expect(err.name).toBe("ReschedulePolicyError");
    });

    it("should floor hoursUntilSlot in message", () => {
      const err = new ReschedulePolicyError(5.99, 24);
      expect(err.message).toContain("5 hours");
    });

    it("a session that has started is no longer movable, whatever the notice rule", () => {
      const err = new ReschedulePolicyError(-2, 24);
      expect(err.message).toBe(
        "This session has already started, so it can no longer be moved.",
      );
      expect(err.message).not.toContain("24 hours");
    });

    it("should expose hoursUntilSlot and minimumHoursRequired properties", () => {
      const err = new ReschedulePolicyError(10.5, 24);
      expect(err.hoursUntilSlot).toBe(10.5);
      expect(err.minimumHoursRequired).toBe(24);
    });

    it("should be instanceof Error", () => {
      const err = new ReschedulePolicyError(10, 24);
      expect(err).toBeInstanceOf(Error);
    });

    it("should have correct name for instanceof checks", () => {
      const err = new ReschedulePolicyError(10, 24);
      expect(err instanceof ReschedulePolicyError).toBe(true);
    });
  });

  describe("AppointmentNotFoundError", () => {
    it("should show 'Appointment not found' for appointment type", () => {
      const err = new AppointmentNotFoundError("appointment", "apt-123");
      expect(err.message).toBe("Appointment not found");
      expect(err.name).toBe("AppointmentNotFoundError");
    });

    it("should show slot message for slot type", () => {
      const err = new AppointmentNotFoundError("slot", "slot-456");
      expect(err.message).toBe("Specified slot not found in this appointment");
    });

    it("should expose resourceType and resourceId", () => {
      const err = new AppointmentNotFoundError("appointment", "apt-789");
      expect(err.resourceType).toBe("appointment");
      expect(err.resourceId).toBe("apt-789");
    });

    it("should handle composite slot IDs (comma-separated)", () => {
      const err = new AppointmentNotFoundError(
        "slot",
        "slot-1, slot-2, slot-3",
      );
      expect(err.resourceId).toBe("slot-1, slot-2, slot-3");
    });

    it("should be instanceof Error", () => {
      const err = new AppointmentNotFoundError("appointment", "apt-1");
      expect(err).toBeInstanceOf(Error);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// CancelAppointmentSchema
// ═══════════════════════════════════════════════════════════════════════════════

describe("CancelAppointmentSchema", () => {
  it("should accept empty object (no reason or notes)", () => {
    const result = CancelAppointmentSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("should accept valid cancellation reason", () => {
    const result = CancelAppointmentSchema.safeParse({
      reason: "SCHEDULE_CONFLICT",
    });
    expect(result.success).toBe(true);
    expect(result.success ? result.data.reason : undefined).toBe(
      "SCHEDULE_CONFLICT",
    );
  });

  it("should accept all valid CancellationReason enum values", () => {
    const reasons = [
      "SCHEDULE_CONFLICT",
      "FOUND_ALTERNATIVE",
      "FINANCIAL_REASONS",
      "PERSONAL_EMERGENCY",
      "NO_LONGER_NEEDED",
      "EXPERT_UNAVAILABLE",
      "EXPERT_EMERGENCY",
      "PAYMENT_FAILED",
      "EXPIRED",
      "OTHER",
    ];
    for (const reason of reasons) {
      const result = CancelAppointmentSchema.safeParse({ reason });
      expect(result.success).toBe(true);
    }
  });

  it("should accept notes string", () => {
    const result = CancelAppointmentSchema.safeParse({
      notes: "Need to cancel due to scheduling conflict",
    });
    expect(result.success).toBe(true);
    expect(result.success ? result.data.notes : undefined).toBe(
      "Need to cancel due to scheduling conflict",
    );
  });

  it("should accept reason and notes together", () => {
    const result = CancelAppointmentSchema.safeParse({
      reason: "PERSONAL_EMERGENCY",
      notes: "Family emergency",
    });
    expect(result.success).toBe(true);
  });

  it("should reject invalid cancellation reason", () => {
    const result = CancelAppointmentSchema.safeParse({
      reason: "INVALID_REASON",
    });
    expect(result.success).toBe(false);
  });

  it("should reject non-string notes", () => {
    const result = CancelAppointmentSchema.safeParse({ notes: 42 });
    expect(result.success).toBe(false);
  });

  it("should accept undefined fields (both optional)", () => {
    const result = CancelAppointmentSchema.safeParse({
      reason: undefined,
      notes: undefined,
    });
    expect(result.success).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Reschedule Route Handler — POST
// ═══════════════════════════════════════════════════════════════════════════════

describe("Reschedule Route Handler - POST", () => {
  let mockTx: ReturnType<typeof makeMockTx>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTx = makeMockTx();

    // Default: authenticated user with matching profile IDs
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "user-1",
        name: "John Doe",
        learnerProfileId: "ce-1",
        expertProfileId: "cp-1",
      },
    });

    // Default: transaction passes callback through to mock tx
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );
  });

  // ─── Authentication ─────────────────────────────────────────────────────

  it("should return 401 when not authenticated", async () => {
    (getSession as Mock).mockResolvedValue(null);

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body.error).toBe("Unauthorized");
  });

  it("should return 401 when session has no user", async () => {
    (getSession as Mock).mockResolvedValue({ user: null });

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(401);
  });

  // ─── Appointment Not Found ──────────────────────────────────────────────

  it("should return 404 when appointment not found", async () => {
    mockTx.appointment.findUnique.mockResolvedValue(null);

    const req = makeRescheduleRequest("nonexistent", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("nonexistent"));
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.error).toContain("not found");
  });

  // ─── 24-Hour Restriction ───────────────────────────────────────────────

  it("should return 400 when slot is within 24 hours", async () => {
    const appointment = makeConsultationAppointment({
      occurrences: [makeSlot("slot-1", NEAR_DATE)],
    });
    mockTx.appointment.findUnique.mockResolvedValue(appointment);

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    // A typed refusal: 409 RESCHEDULE_WINDOW, the sentence the toast shows.
    expect(res.status).toBe(409);
    expect(body.code).toBe("RESCHEDULE_WINDOW");
    expect(body.error).toContain("24 hours");
  });

  it("refuses a session exactly 24 hours away: isTooSoonFor draws the one boundary", async () => {
    // Only the clock is frozen; timers and microtasks run for real.
    vi.useFakeTimers({
      toNotFake: [
        "nextTick",
        "setImmediate",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "queueMicrotask",
      ],
    });
    const now = Date.now();
    vi.setSystemTime(now);
    try {
      const appointment = makeConsultationAppointment({
        occurrences: [makeSlot("slot-1", new Date(now + 24 * 60 * 60 * 1000))],
      });
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      const req = makeRescheduleRequest("apt-1", "CONSULTATION");
      const res = await rescheduleHandler(req, makeParams("apt-1"));

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("RESCHEDULE_WINDOW");
    } finally {
      vi.useRealTimers();
    }
  });

  it("should enforce 24-hour restriction even if only one of multiple slots is near", async () => {
    const appointment = makeMentorshipAppointment({
      occurrences: [
        makeSlot("slot-1", FUTURE_DATE), // 48h ahead — OK
        makeSlot("slot-2", NEAR_DATE), // 12h ahead — too close
      ],
    });
    mockTx.appointment.findUnique.mockResolvedValue(appointment);

    const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
      slotIds: ["slot-1", "slot-2"],
    });
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(409);
  });

  it.each([
    ["learner", { expertProfileId: undefined }],
    ["expert", { learnerProfileId: undefined }],
  ])(
    "lets the %s propose times inside 24 hours; the proposal lapses when the join window opens",
    async (_side, profile) => {
      (getSession as Mock).mockResolvedValue({
        user: {
          id: "user-1",
          learnerProfileId: "ce-1",
          expertProfileId: "cp-1",
          ...profile,
        },
      });
      mockTx.appointment.findUnique.mockResolvedValue(
        makeConsultationAppointment({
          occurrences: [makeSlot("slot-1", NEAR_DATE)],
        }),
      );
      const startsAt = new Date(NEAR_DATE.getTime() + 2 * 60 * 60 * 1000);
      const res = await rescheduleHandler(
        makeRescheduleRequest("apt-1", "CONSULTATION", {
          proposedSlots: [
            {
              startsAt: startsAt.toISOString(),
              endsAt: new Date(
                startsAt.getTime() + 30 * 60 * 1000,
              ).toISOString(),
            },
          ],
        }),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(200);
      expect(mockTx.rescheduleRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            expiresAt: new Date(NEAR_DATE.getTime() - 15 * 60 * 1000),
          }),
        }),
      );
    },
  );

  it("refuses a proposed time an unpaid booking's acceptance could not place", async () => {
    mockTx.consultation.count.mockResolvedValue(0);
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment({
        occurrences: [makeSlot("slot-1", NEAR_DATE)],
      }),
    );
    const startsAt = new Date(Date.now() + 60 * 60 * 1000);
    const res = await rescheduleHandler(
      makeRescheduleRequest("apt-1", "CONSULTATION", {
        proposedSlots: [
          {
            startsAt: startsAt.toISOString(),
            endsAt: new Date(startsAt.getTime() + 30 * 60 * 1000).toISOString(),
          },
        ],
      }),
      makeParams("apt-1"),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "PROPOSAL_TOO_SOON",
      error: "New times must be at least 2 hours away.",
    });
    expect(mockTx.rescheduleRequest.create).not.toHaveBeenCalled();
  });

  it("refuses to move a 1:1 to a time past the booking horizon", async () => {
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment({
        occurrences: [makeSlot("slot-1", NEAR_DATE)],
      }),
    );
    const startsAt = new Date(Date.now() + 91 * 24 * 60 * 60 * 1000);
    startsAt.setUTCMinutes(0, 0, 0);
    const res = await rescheduleHandler(
      makeRescheduleRequest("apt-1", "CONSULTATION", {
        proposedSlots: [
          {
            startsAt: startsAt.toISOString(),
            endsAt: new Date(startsAt.getTime() + 30 * 60 * 1000).toISOString(),
          },
        ],
      }),
      makeParams("apt-1"),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "SLOT_TOO_FAR",
      error: "Bookings open up to 90 days ahead. Pick an earlier time.",
    });
    expect(mockTx.rescheduleRequest.create).not.toHaveBeenCalled();
  });

  it("judges the horizon by the session's start, so an hour starting on it may run past it", async () => {
    const HALF_HOUR = 30 * 60 * 1000;
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment(),
    );
    const start =
      Math.floor((Date.now() + 90 * 24 * 60 * 60 * 1000) / HALF_HOUR) *
      HALF_HOUR;
    const res = await rescheduleHandler(
      makeRescheduleRequest("apt-1", "CONSULTATION", {
        proposedSlots: [start, start + HALF_HOUR].map((at) => ({
          startsAt: new Date(at).toISOString(),
          endsAt: new Date(at + HALF_HOUR).toISOString(),
        })),
      }),
      makeParams("apt-1"),
    );
    expect(res.status).toBe(200);
    expect(mockTx.rescheduleRequest.create).toHaveBeenCalled();
  });

  it("once the release is committed, a spent budget starts no auto-confirm: the proposal waits for the other side and the answer is 200", async () => {
    const HALF_HOUR = 30 * 60 * 1000;
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment(),
    );
    const start =
      Math.floor((Date.now() + 30 * 24 * 60 * 60 * 1000) / HALF_HOUR) *
      HALF_HOUR;
    const clock = requestClock();
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => {
        const committed = await callback(mockTx);
        clock.now = clock.startedAt + 22_000;
        return committed;
      },
    );

    const res = await rescheduleHandler(
      makeRescheduleRequest("apt-1", "CONSULTATION", {
        proposedSlots: [start, start + HALF_HOUR].map((at) => ({
          startsAt: new Date(at).toISOString(),
          endsAt: new Date(at + HALF_HOUR).toISOString(),
        })),
      }),
      makeParams("apt-1"),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      autoConfirmed: false,
      autoConfirmReason: "APPOINTMENT_BUSY",
      outcome: "AWAITING_ANSWER",
    });
  });

  // ─── CONSULTATION Reschedule ────────────────────────────────────────────

  describe("CONSULTATION", () => {
    it("should mark all slots as tentative and update status to PENDING", async () => {
      const appointment = makeConsultationAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      const req = makeRescheduleRequest("apt-1", "CONSULTATION");
      const res = await rescheduleHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.rescheduleType).toBe("entire_booking");
      expect(body.slotsAffected).toBe(2);

      // Verify slots marked tentative by appointmentId (non-subscription path)
      expect(
        mockTx.appointmentOccurrence.updateManyAndReturn,
      ).toHaveBeenCalledWith(
        // objectContaining: `select` is the helper's own business.
        expect.objectContaining({
          where: {
            appointmentId: "apt-1",
            // #837 — reschedule never resurrects COMPLETED/CANCELLED history
            completionStatus: { in: ["SCHEDULED"] },
          },
          data: { isTentative: true, completionStatus: "RESCHEDULED" },
        }),
      );

      // Verify consultation status reverted
      expect(mockTx.consultation.updateMany).toHaveBeenCalledWith({
        where: {
          id: "cons-1",
          status: { in: ["APPROVED"] },
        },
        // E2E-audit P0 — the PENDING flip MUST refresh requestedAt. The
        // stale-request expiry sweep keys its PENDING cohort on that column,
        // so a reschedule that left the original timestamp made any booking
        // older than 48h read as stale: the next hourly run EXPIRED and fully
        // refunded a live booking whose proposal was still open.
        data: { status: "PENDING", requestedAt: expect.any(Date) },
      });
    });
  });

  it("renews the booking's lock before replaying a deadlocked release", async () => {
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment(),
    );
    await expectRenewedBeforeEachAttempt(
      () =>
        rescheduleHandler(
          makeRescheduleRequest("apt-1", "CONSULTATION"),
          makeParams("apt-1"),
        ),
      [renewAppointmentLock as Mock],
    );
  });

  // ─── Reschedule caps (counted from the release history) ─────────────────

  describe("caps", () => {
    /** Requests on the side that moved session 1 (released, never restored). */
    const moves = (n: number, status = "ACCEPTED") =>
      Array.from({ length: n }, (_, i) => ({
        id: `req-${i}`,
        status,
        createdAt: new Date(Date.UTC(2026, 9, 1 + i)),
        releasedSessions: [{ ordinal: 1, startsAt: FUTURE_DATE.toISOString() }],
        releasedOccurrenceIds: [`gone-${i}`],
      }));

    it("refuses an expert's third reschedule, proposal or not", async () => {
      (getSession as Mock).mockResolvedValue({
        user: { id: "expert-1", expertProfileId: "cp-1" },
      });
      mockTx.appointment.findUnique.mockResolvedValue(
        makeConsultationAppointment(),
      );
      mockTx.rescheduleRequest.findMany.mockResolvedValue(moves(2));

      const res = await rescheduleHandler(
        makeRescheduleRequest("apt-1", "CONSULTATION"),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("EXPERT_RESCHEDULE_CAP");
      expect(mockTx.rescheduleRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            appointmentId: "apt-1",
            initiatorRole: "EXPERT",
            status: { not: "WITHDRAWN" },
          }),
        }),
      );
    });

    it.each([
      { moved: [1, 2], target: 3, status: 200, code: undefined },
      { moved: [3, 3], target: 3, status: 409, code: "EXPERT_RESCHEDULE_CAP" },
    ])(
      "counts an expert's moves per session on a plan: moved $moved, moving $target answers $status",
      async ({ moved, target, status, code }) => {
        (getSession as Mock).mockResolvedValue({
          user: { id: "expert-1", expertProfileId: "cp-1" },
        });
        mockTx.appointment.findUnique.mockResolvedValue(
          makeMentorshipAppointment({
            occurrences: [
              makeSlot(`slot-${target}`, FUTURE_DATE, { ordinal: target }),
            ],
          }),
        );
        mockTx.rescheduleRequest.findMany.mockResolvedValue(
          moved.map((ordinal, i) => ({
            ...moves(1)[0],
            id: `req-${i}`,
            releasedSessions: [
              { ordinal, startsAt: FUTURE_DATE.toISOString() },
            ],
          })),
        );

        const res = await rescheduleHandler(
          makeRescheduleRequest("apt-1", "MENTORSHIP"),
          makeParams("apt-1"),
        );

        expect(res.status).toBe(status);
        expect((await res.json()).code).toBe(code);
      },
    );

    it("holds the learner cap per session across accept → reschedule again (replaced rows are gone)", async () => {
      mockTx.appointment.findUnique.mockResolvedValue(
        makeConsultationAppointment({
          occurrences: [makeSlot("slot-3", FUTURE_DATE)],
        }),
      );
      mockTx.rescheduleRequest.findMany.mockResolvedValue(moves(2));

      const res = await rescheduleHandler(
        makeRescheduleRequest("apt-1", "CONSULTATION"),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(422);
      expect((await res.json()).code).toBe("MAX_RESCHEDULES_EXCEEDED");
    });

    it("does not charge a request whose ending put the booking back", async () => {
      mockTx.appointment.findUnique.mockResolvedValue(
        makeConsultationAppointment({
          occurrences: [makeSlot("slot-3", FUTURE_DATE)],
        }),
      );
      // The database answers only unrestored requests.
      mockTx.rescheduleRequest.findMany.mockResolvedValue([]);

      const res = await rescheduleHandler(
        makeRescheduleRequest("apt-1", "CONSULTATION"),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(200);
      expect(mockTx.rescheduleRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ restoredAt: null }),
        }),
      );
    });
  });

  // ─── MENTORSHIP Reschedule ────────────────────────────────────────────

  describe("MENTORSHIP", () => {
    it("should mark ALL mentorship slots tentative when no slotIds provided", async () => {
      // the mentorship is ONE wrapper; every session is a row on it.
      const appointment = makeMentorshipAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      const req = makeRescheduleRequest("apt-1", "MENTORSHIP");
      const res = await rescheduleHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.rescheduleType).toBe("entire_booking");

      // Should mark every live row of the one wrapper tentative
      expect(
        mockTx.appointmentOccurrence.updateManyAndReturn,
      ).toHaveBeenCalledWith(
        // objectContaining: `select` is the helper's own business.
        expect.objectContaining({
          where: {
            appointmentId: "apt-1",
            completionStatus: { in: ["SCHEDULED"] },
          },
          data: { isTentative: true, completionStatus: "RESCHEDULED" },
        }),
      );

      // Should update mentorship status
      expect(mockTx.mentorship.updateMany).toHaveBeenCalledWith({
        where: {
          id: "sub-1",
          status: { in: ["APPROVED"] },
        },
        // E2E-audit P0 — the PENDING flip MUST refresh requestedAt. The
        // stale-request expiry sweep keys its PENDING cohort on that column,
        // so a reschedule that left the original timestamp made any booking
        // older than 48h read as stale: the next hourly run EXPIRED and fully
        // refunded a live booking whose proposal was still open.
        data: { status: "PENDING", requestedAt: expect.any(Date) },
      });
    });

    it("should mark only specified slots when slotIds provided (individual)", async () => {
      const appointment = makeMentorshipAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
        slotIds: ["slot-1"],
      });
      const res = await rescheduleHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.rescheduleType).toBe("individual_session");
      expect(body.slotsAffected).toBe(1);

      // #1554 — one row is one session, so exactly the named rows are
      // released; releasing by appointment would free the whole programme.
      expect(
        mockTx.appointmentOccurrence.updateManyAndReturn,
      ).toHaveBeenCalledWith(
        // objectContaining: `select` is the helper's own business.
        expect.objectContaining({
          where: {
            appointmentId: "apt-1",
            id: { in: ["slot-1"] },
            completionStatus: { in: ["SCHEDULED"] },
          },
          data: { isTentative: true, completionStatus: "RESCHEDULED" },
        }),
      );
    });

    it("should return 'multiple_sessions' type when slotIds span multiple sessions", async () => {
      const appointment = makeMentorshipAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      // #448 / #1554 — multiple_sessions means several occurrence rows: each
      // row is one session of the one wrapper.
      const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
        slotIds: ["slot-1", "slot-2"],
      });
      const res = await rescheduleHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.rescheduleType).toBe("multiple_sessions");
      expect(body.sessionsAffected).toBe(2);
      expect(body.slotsAffected).toBe(2);
    });

    it("answers 409 when the partial path's locking touch matches no live parent", async () => {
      // #1583 A-P0-03 — the touch is an updateMany so the row lock is held
      // to commit; a zero count means a sweep terminalised the parent first.
      const appointment = makeMentorshipAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);
      mockTx.mentorship.updateMany.mockResolvedValueOnce({ count: 0 });

      const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
        slotIds: ["slot-1"],
      });
      const res = await rescheduleHandler(req, makeParams("apt-1"));

      expect(res.status).toBe(409);
      expect(mockTx.mentorship.updateMany).toHaveBeenCalledWith({
        where: { id: "sub-1", status: "APPROVED" },
        data: { updatedAt: expect.any(Date) },
      });
    });

    it("should return 404 when requested slotIds not found in mentorship", async () => {
      const appointment = makeMentorshipAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
        slotIds: ["slot-1", "nonexistent-slot"],
      });
      const res = await rescheduleHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(404);
      expect(body.error).toContain("not found");
    });

    it("names the open request, not a missing session, to the side that lost the race for it", async () => {
      const appointment = makeMentorshipAppointment();
      appointment.occurrences[0].completionStatus = "RESCHEDULED";
      mockTx.appointment.findUnique.mockResolvedValue(appointment);
      mockTx.rescheduleRequest.findFirst.mockResolvedValueOnce({ id: "rr-1" });

      const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
        slotIds: ["slot-1"],
      });
      const res = await rescheduleHandler(req, makeParams("apt-1"));

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("RESCHEDULE_ALREADY_OPEN");
    });

    it("should support legacy single slotId parameter", async () => {
      const appointment = makeMentorshipAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
        slotId: "slot-1", // legacy single slotId (not array)
      });
      const res = await rescheduleHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.rescheduleType).toBe("individual_session");
      expect(body.slotsAffected).toBe(1);
    });
  });

  // ─── WEBINAR Reschedule ─────────────────────────────────────────────────

  describe("WEBINAR", () => {
    it("refuses a webinar release: webinars re-time instead", async () => {
      const appointment = makeWebinarAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      const req = makeRescheduleRequest("apt-1", "WEBINAR");
      const res = await rescheduleHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.code).toBe("USE_RETIME");
    });
  });

  // ─── CLASS Reschedule ───────────────────────────────────────────────────

  describe("CLASS", () => {
    it("refuses a class release: class sessions cancel + make-up instead", async () => {
      const appointment = makeClassAppointment();
      mockTx.appointment.findUnique.mockResolvedValue(appointment);

      const req = makeRescheduleRequest("apt-1", "CLASS");
      const res = await rescheduleHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.code).toBe("USE_SESSION_CANCEL");
    });
  });

  // ─── Response Messages ──────────────────────────────────────────────────

  it("should return 'All sessions marked' message for entire_booking", async () => {
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment(),
    );

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(body.message).toContain("All sessions marked for rescheduling");
  });

  it("should return session(s) message for partial reschedule", async () => {
    const appointment = makeMentorshipAppointment();
    mockTx.appointment.findUnique.mockResolvedValue(appointment);

    const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
      slotIds: ["slot-1"],
    });
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(body.message).toContain("session(s) marked for rescheduling");
  });

  // ─── Edge Cases ─────────────────────────────────────────────────────────

  it("replays the committed answer for a repeated Idempotency-Key instead of releasing again", async () => {
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment(),
    );
    const send = () =>
      rescheduleHandler(
        new Request(
          "http://localhost/api/appointments/apt-1/reschedule?type=CONSULTATION",
          {
            method: "POST",
            body: JSON.stringify({}),
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": "reschedule-key-0001",
            },
          },
        ) as unknown as NextRequest,
        makeParams("apt-1"),
      );

    const first = await send();
    const firstBody = await first.json();
    const releases = (prisma.$transaction as Mock).mock.calls.length;
    const second = await send();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers.get("Idempotent-Replay")).toBe("true");
    expect(await second.json()).toEqual(firstBody);
    expect((prisma.$transaction as Mock).mock.calls.length).toBe(releases);
  });

  it("refuses a malformed session list rather than releasing the whole booking", async () => {
    mockTx.appointment.findUnique.mockResolvedValue(
      makeMentorshipAppointment(),
    );

    const req = makeRescheduleRequest("apt-1", "MENTORSHIP", {
      slotIds: [42],
    });
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe("INVALID_SLOT_IDS");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("should handle empty body gracefully", async () => {
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment(),
    );

    const req = new Request(
      "http://localhost/api/appointments/apt-1/reschedule?type=CONSULTATION",
      { method: "POST" },
    ) as unknown as NextRequest;
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  it("refuses a release with no session to move", async () => {
    const appointment = makeConsultationAppointment({
      occurrences: [],
    });
    mockTx.appointment.findUnique.mockResolvedValue(appointment);
    mockTx.appointmentOccurrence.updateManyAndReturn.mockResolvedValueOnce([]);

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("NO_RESCHEDULABLE_SLOTS");
  });

  it("should return 409 NO_RESCHEDULABLE_SLOTS when booking has occurrences but zero live slots moved", async () => {
    const appointment = makeConsultationAppointment();
    mockTx.appointment.findUnique.mockResolvedValue(appointment);
    mockTx.appointmentOccurrence.updateManyAndReturn.mockResolvedValueOnce([]);

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("NO_RESCHEDULABLE_SLOTS");
  });

  it("refuses a party release of a parked session as nothing to move, not as a 24-hour window", async () => {
    const appointment = makeConsultationAppointment({
      occurrences: [
        makeSlot("slot-1", NEAR_DATE, {
          completionStatus: "RESCHEDULED",
          isTentative: true,
        }),
      ],
    });
    mockTx.appointment.findUnique.mockResolvedValue(appointment);
    mockTx.appointmentOccurrence.updateManyAndReturn.mockResolvedValueOnce([]);

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("NO_RESCHEDULABLE_SLOTS");
  });

  it("releases only SCHEDULED rows for a party, so a restore never revives a parked one", async () => {
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment({
        occurrences: [
          makeSlot("slot-1", FUTURE_DATE),
          makeSlot("slot-2", NEAR_DATE, {
            completionStatus: "RESCHEDULED",
            isTentative: true,
          }),
        ],
      }),
    );

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
    const flip = mockTx.appointmentOccurrence.updateManyAndReturn.mock
      .calls[0][0] as { where: { completionStatus: unknown } };
    expect(flip.where.completionStatus).toEqual({ in: ["SCHEDULED"] });
  });

  it("should return 500 for unexpected errors", async () => {
    (prisma.$transaction as Mock).mockRejectedValue(
      new Error("Database connection lost"),
    );

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("Failed to request reschedule");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Cancel Route Handler — POST
// ═══════════════════════════════════════════════════════════════════════════════

describe("Cancel Route Handler - POST", () => {
  let mockTx: ReturnType<typeof makeMockTx>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTx = makeMockTx();

    // Default: authenticated user with matching profile IDs
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "user-1",
        name: "John Doe",
        learnerProfileId: "ce-1",
        expertProfileId: "cp-1",
      },
    });

    // Default: consultation appointment found (pre-transaction fetch)
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );

    // Default: transaction passes callback through
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );
  });

  // ─── Authentication ─────────────────────────────────────────────────────

  it("should return 401 when not authenticated", async () => {
    (getSession as Mock).mockResolvedValue(null);

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body.error).toBe("Unauthorized");
  });

  // ─── Appointment Not Found ──────────────────────────────────────────────

  it("should return 404 when appointment not found", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(null);

    const req = makeCancelRequest("nonexistent");
    const res = await cancelHandler(req, makeParams("nonexistent"));
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.error).toBe("Appointment not found");
  });

  // ─── Body Validation ───────────────────────────────────────────────────

  it("should return 400 for invalid cancellation reason", async () => {
    const req = makeCancelRequest("apt-1", { reason: "INVALID_REASON" });
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Validation failed");
    expect(body.details).toBeDefined();
  });

  // ─── CONSULTATION Cancellation ──────────────────────────────────────────

  it("renews both of its locks before replaying a deadlocked cancel", async () => {
    const renewEventLock = vi.fn(async () => undefined);
    (withEventCheckoutLock as Mock).mockImplementationOnce(
      async (_key: unknown, fn: (renew: () => Promise<void>) => unknown) =>
        fn(renewEventLock),
    );
    await expectRenewedBeforeEachAttempt(
      () => cancelHandler(makeCancelRequest("apt-1", {}), makeParams("apt-1")),
      [renewEventLock, renewAppointmentLock as Mock],
    );
  });

  describe("CONSULTATION", () => {
    it("should update consultation with cancellation data and soft-cancel slots", async () => {
      const appointment = makeConsultationAppointment();
      (prisma.appointment.findUnique as Mock).mockResolvedValue(appointment);

      const req = makeCancelRequest("apt-1", {
        reason: "SCHEDULE_CONFLICT",
        notes: "Cannot make it",
      });
      const res = await cancelHandler(req, makeParams("apt-1"));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.cancellationReason).toBe("SCHEDULE_CONFLICT");

      // Verify consultation updated with cancellation data
      expect(mockTx.consultation.updateMany).toHaveBeenCalledWith({
        where: {
          id: "cons-1",
          status: {
            // Pinned to the status this cancel read in its own transaction.
            in: ["APPROVED"],
          },
        },
        data: expect.objectContaining({
          status: "CANCELLED",
          cancellationReason: "SCHEDULE_CONFLICT",
          cancellationNotes: "Cannot make it",
          cancelledById: "user-1",
        }),
      });

      // Verify slots soft-cancelled (not hard-deleted — preserves payment
      // audit trail); only live SCHEDULED slots flip, history is never
      // re-stamped.
      expect(
        mockTx.appointmentOccurrence.updateManyAndReturn,
      ).toHaveBeenCalledWith(
        // objectContaining: `select` is the helper's own business.
        expect.objectContaining({
          // RESCHEDULED counts too: a slot released by a pending reschedule is
          // not SCHEDULED, and skipping it left non-terminal rows on a booking
          // that no longer exists. UNVERIFIED stays out: the quote counted it
          // delivered and it waits for an ops verdict.
          where: {
            appointmentId: "apt-1",
            completionStatus: {
              in: ["SCHEDULED", "RESCHEDULED"],
            },
          },
          // The tombstone is the other half of the soft-cancel (#676 A10).
          data: { completionStatus: "CANCELLED", deletedAt: expect.any(Date) },
        }),
      );

      // Verify appointment is NOT deleted (soft-cancel preserves records)
      expect(mockTx.appointment.delete).not.toHaveBeenCalled();
    });

    it("should soft-cancel slots via updateMany (not deleteMany)", async () => {
      const req = makeCancelRequest("apt-1");
      await cancelHandler(req, makeParams("apt-1"));

      // Soft-cancel: a completionStatus write, not deleteMany
      expect(
        mockTx.appointmentOccurrence.updateManyAndReturn,
      ).toHaveBeenCalled();
      expect(mockTx.appointmentOccurrence.deleteMany).not.toHaveBeenCalled();
      expect(mockTx.appointment.delete).not.toHaveBeenCalled();
    });
  });

  // ─── MENTORSHIP Cancellation ──────────────────────────────────────────

  describe("MENTORSHIP", () => {
    it("should update mentorship with cancellation data", async () => {
      const appointment = makeMentorshipAppointment();
      (prisma.appointment.findUnique as Mock).mockResolvedValue(appointment);

      const req = makeCancelRequest("apt-1", {
        reason: "FINANCIAL_REASONS",
      });
      const res = await cancelHandler(req, makeParams("apt-1"));

      expect(res.status).toBe(200);
      expect(mockTx.mentorship.updateMany).toHaveBeenCalledWith({
        where: {
          id: "sub-1",
          status: {
            // Pinned to the status this cancel read in its own transaction.
            in: ["APPROVED"],
          },
          // Pinned to the removed-session count the quote was priced on.
          sessionsRefunded: 0,
        },
        data: expect.objectContaining({
          status: "CANCELLED",
          cancellationReason: "FINANCIAL_REASONS",
          cancelledById: "user-1",
        }),
      });
    });
  });

  // ─── WEBINAR Cancellation ───────────────────────────────────────────────

  describe("WEBINAR", () => {
    it("should update webinar to CANCELLED", async () => {
      const appointment = makeWebinarAppointment();
      (prisma.appointment.findUnique as Mock).mockResolvedValue(appointment);

      const req = makeCancelRequest("apt-1");
      const res = await cancelHandler(req, makeParams("apt-1"));

      expect(res.status).toBe(200);

      expect(mockTx.webinar.updateMany).toHaveBeenCalledWith({
        where: {
          id: "web-1",
          status: { in: ["DRAFT", "SCHEDULED"] },
        },
        data: { status: "CANCELLED" },
      });
    });
  });

  // ─── CLASS Cancellation ─────────────────────────────────────────────────

  describe("CLASS", () => {
    it("should update class to CANCELLED", async () => {
      const appointment = makeClassAppointment();
      (prisma.appointment.findUnique as Mock).mockResolvedValue(appointment);

      const req = makeCancelRequest("apt-1");
      const res = await cancelHandler(req, makeParams("apt-1"));

      expect(res.status).toBe(200);

      expect(mockTx.class.updateMany).toHaveBeenCalledWith({
        where: {
          id: "cls-1",
          status: { in: ["DRAFT", "SCHEDULED"] },
        },
        data: { status: "CANCELLED" },
      });
    });
  });

  // ─── A live payment dispute ─────────────────────────────────────────────

  describe("an open payment dispute", () => {
    beforeEach(() => {
      (prisma.dispute.findFirst as Mock).mockResolvedValue({ id: "dp-1" });
    });
    afterEach(() => {
      (prisma.dispute.findFirst as Mock).mockResolvedValue(null);
    });

    it("refuses to cancel a 1:1 booking", async () => {
      const res = await cancelHandler(
        makeCancelRequest("apt-1"),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("DISPUTE_ACTIVE");
      expect(mockTx.consultation.updateMany).not.toHaveBeenCalled();
    });

    it("on one seat does not block cancelling the class for every seat", async () => {
      (prisma.appointment.findUnique as Mock).mockResolvedValue(
        makeClassAppointment(),
      );

      const res = await cancelHandler(
        makeCancelRequest("apt-1"),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(200);
      expect(mockTx.class.updateMany).toHaveBeenCalled();
    });

    it("on one seat does not block cancelling the webinar", async () => {
      (prisma.appointment.findUnique as Mock).mockResolvedValue(
        makeWebinarAppointment(),
      );

      const res = await cancelHandler(
        makeCancelRequest("apt-1"),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(200);
      expect(mockTx.webinar.updateMany).toHaveBeenCalled();
    });
  });

  // ─── No Body ───────────────────────────────────────────────────────────

  it("should cancel without reason when no body provided", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );

    const req = new Request("http://localhost/api/appointments/apt-1/cancel", {
      method: "POST",
    }) as unknown as NextRequest;
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);

    // Cancellation data should have null reason and notes
    expect(mockTx.consultation.updateMany).toHaveBeenCalledWith({
      where: {
        id: "cons-1",
        status: {
          in: ["APPROVED"],
        },
      },
      data: expect.objectContaining({
        status: "CANCELLED",
        cancellationReason: null,
        cancellationNotes: null,
      }),
    });
  });

  // A group event rings one bell per link, so its recipients span the calls.
  const bellRecipients = (): string[] =>
    (notifyAppointmentCancelled as Mock).mock.calls.flatMap(([ids]) => ids);

  // ─── Notifications ─────────────────────────────────────────────────────

  it("should fire notification to expert and learner", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );

    const req = makeCancelRequest("apt-1", { reason: "OTHER" });
    await cancelHandler(req, makeParams("apt-1"));

    expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
      expect.arrayContaining(["expert-1", "user-1"]),
      expect.objectContaining({
        appointmentType: "CONSULTATION",
        reason: "OTHER",
      }),
      expect.not.objectContaining({ required: expect.anything() }),
    );
  });

  // #1003 — a cancelled group event used to notify NOBODY: the recipient list
  // was only assembled for the 1:1 types, so the organiser and every paying
  // attendee learned about it by finding an empty calendar.
  it("should notify the organiser and every paid attendee of a cancelled webinar", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeWebinarAppointment({
        webinar: {
          id: "web-1",
          status: "SCHEDULED",
          webinarPlan: {
            title: "Intro to X",
            expertProfileId: "cp-1",
            expertProfile: {
              user: { id: "expert-1", name: "Dr Who" },
            },
          },
        },
      }),
    );
    (prisma.payment.findMany as Mock).mockResolvedValue([
      { userId: "attendee-1", paymentIntent: "order_1" },
      { userId: "attendee-2", paymentIntent: "order_2" },
      // Duplicate seats must not produce duplicate notifications.
      { userId: "attendee-1", paymentIntent: "order_1" },
    ]);
    // #1780 R-3 — the roster is the live seats; every payment here holds one.
    (prisma.appointmentParticipant.findMany as Mock).mockResolvedValue([
      { userId: "attendee-1" },
      { userId: "attendee-2" },
    ]);

    const req = makeCancelRequest("apt-1", { reason: "OTHER" });
    await cancelHandler(req, makeParams("apt-1"));

    expect(bellRecipients().sort()).toEqual([
      "attendee-1",
      "attendee-2",
      "expert-1",
    ]);
    expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        appointmentType: "WEBINAR",
        planTitle: "Intro to X",
      }),
      expect.anything(),
    );
  });

  it("should notify the roster of a cancelled class too", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeClassAppointment({
        class: {
          id: "cls-1",
          status: "SCHEDULED",
          classPlan: {
            title: "Weekly Cohort",
            expertProfileId: "cp-1",
            expertProfile: {
              user: { id: "expert-1", name: "Dr Who" },
            },
          },
        },
      }),
    );
    (prisma.payment.findMany as Mock).mockResolvedValue([
      { userId: "attendee-9", paymentIntent: "order_9" },
    ]);
    (prisma.appointmentParticipant.findMany as Mock).mockResolvedValue([
      { userId: "attendee-9" },
    ]);

    const req = makeCancelRequest("apt-1");
    await cancelHandler(req, makeParams("apt-1"));

    expect(bellRecipients().sort()).toEqual(["attendee-9", "expert-1"]);
  });

  it("revokes the seats its own commit released, never a seat that ended earlier", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeClassAppointment({
        class: {
          id: "cls-1",
          status: "SCHEDULED",
          classPlan: {
            title: "Weekly Cohort",
            expertProfileId: "cp-1",
            expertProfile: {
              user: { id: "expert-1", name: "Dr Who" },
            },
          },
        },
      }),
    );
    (prisma.payment.findMany as Mock).mockResolvedValue([]);
    // The pre-lock roster misses a seat that landed before the commit; an earlier
    // leaver's seat is already released, so the sweep does not move it.
    (prisma.appointmentParticipant.findMany as Mock).mockImplementation(
      async ({ where }: { where: { status?: { in?: string[] } } }) =>
        where.status?.in?.includes("CANCELLED")
          ? [{ userId: "attendee-9" }, { userId: "attendee-left" }]
          : [{ userId: "attendee-9" }],
    );
    mockTx.appointmentParticipant.findMany.mockResolvedValueOnce([
      { id: "seat-9", status: "CONFIRMED" },
    ]);
    mockTx.appointmentParticipant.updateManyAndReturn.mockResolvedValue([
      { userId: "attendee-9", role: "LEARNER" },
      { userId: "attendee-late", role: "LEARNER" },
      { userId: "expert-1", role: "EXPERT" },
    ]);

    await cancelHandler(makeCancelRequest("apt-1"), makeParams("apt-1"));
    (prisma.appointmentParticipant.findMany as Mock).mockResolvedValue([]);

    const released = ["attendee-9", "attendee-late"];
    expect(persistSeatRevocationInTx).toHaveBeenCalledTimes(1);
    expect(persistSeatRevocationInTx).toHaveBeenCalledWith(
      mockTx,
      "apt-1",
      released,
    );
    expect(revokeEndedSeatAccess).toHaveBeenCalledWith(
      "apt-1",
      released,
      seatGeneration,
      expect.any(Number),
    );
  });

  it("writes a 1:1 learner's seat row in the cancel commit and settles that generation", async () => {
    const res = await cancelHandler(
      makeCancelRequest("apt-1"),
      makeParams("apt-1"),
    );

    expect(res.status).toBe(200);
    expect(persistSeatRevocationInTx).toHaveBeenCalledWith(mockTx, "apt-1", [
      "user-1",
    ]);
    expect(revokeEndedSeatAccess).toHaveBeenCalledWith(
      "apt-1",
      ["user-1"],
      seatGeneration,
      expect.any(Number),
    );
  });

  it("a replayed 1:1 cancel runs no transaction write and persists its learner's row itself", async () => {
    mockTx.consultation.updateMany.mockResolvedValue({ count: 0 });
    (
      prisma as unknown as { consultation: { findUnique: Mock } }
    ).consultation.findUnique.mockResolvedValueOnce({
      status: "CANCELLED",
      cancelledById: "user-1",
      cancelledAt: new Date(),
      cancellationReason: null,
    });

    const res = await cancelHandler(
      makeCancelRequest("apt-1"),
      makeParams("apt-1"),
    );

    expect(res.status).toBe(200);
    expect((await res.json()).replayed).toBe(true);
    expect(persistSeatRevocationInTx).not.toHaveBeenCalled();
    expect(revokeEndedSeatAccess).toHaveBeenCalledWith(
      "apt-1",
      ["user-1"],
      undefined,
      expect.any(Number),
    );
  });

  it("tells free and credit seats too, not only paid ones (#1780 R-3)", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeClassAppointment({
        class: {
          id: "cls-1",
          status: "SCHEDULED",
          classPlan: {
            title: "Weekly Cohort",
            expertProfileId: "cp-1",
            expertProfile: {
              user: { id: "expert-1", name: "Dr Who" },
            },
          },
        },
      }),
    );
    (prisma.payment.findMany as Mock).mockResolvedValue([
      { userId: "attendee-credit", paymentIntent: "free_1", amountPaise: 0 },
    ]);
    (prisma.appointmentParticipant.findMany as Mock).mockResolvedValue([
      { userId: "attendee-credit" },
      { userId: "attendee-free" },
    ]);

    await cancelHandler(makeCancelRequest("apt-1"), makeParams("apt-1"));

    expect(bellRecipients()).toEqual(
      expect.arrayContaining(["attendee-credit", "attendee-free"]),
    );
  });

  // ─── Response ──────────────────────────────────────────────────────────

  it("should include cancelledAt timestamp in response", async () => {
    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(body.cancelledAt).toBeDefined();
  });

  // ─── Error Handling ─────────────────────────────────────────────────────

  it("should return 500 for unexpected database errors", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );
    (prisma.$transaction as Mock).mockRejectedValue(
      new Error("Transaction failed"),
    );

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("Failed to cancel appointment");
  });

  it("should identify canceller as expert when expert cancels", async () => {
    // Session user is the expert
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "expert-1",
        name: "Dr. Smith",
        expertProfileId: "cp-1",
      },
    });
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );

    const req = makeCancelRequest("apt-1", { reason: "EXPERT_EMERGENCY" });
    await cancelHandler(req, makeParams("apt-1"));

    expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        cancelledBy: "expert",
      }),
      // The host side cancelled: the buyer hears it whatever their switches say.
      expect.objectContaining({
        required: { kind: "CANCELLED_BY_HOST", recipients: ["user-1"] },
      }),
    );
  });

  it("should identify canceller as learner when learner cancels", async () => {
    // Session user is the learner (user-1)
    (getSession as Mock).mockResolvedValue({
      user: {
        id: "user-1",
        name: "John Doe",
        learnerProfileId: "ce-1",
      },
    });
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );

    const req = makeCancelRequest("apt-1", { reason: "SCHEDULE_CONFLICT" });
    await cancelHandler(req, makeParams("apt-1"));

    expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        cancelledBy: "learner",
      }),
      expect.not.objectContaining({ required: expect.anything() }),
    );
  });

  it("once committed, a spent budget fails nothing: the durable steps are left to their sweeps and the notices still go", async () => {
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeWebinarAppointment(),
    );
    const clock = requestClock();
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => {
        const committed = await callback(mockTx);
        clock.now = clock.startedAt + 22_500;
        return committed;
      },
    );

    const res = await cancelHandler(
      makeCancelRequest("apt-1"),
      makeParams("apt-1"),
    );

    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    const { refundWholeEventPayments } =
      await import("../../lib/payments/operations/event-refunds");
    // The inline refund bite and the seat revocation end with the request, not after it.
    expect(vi.mocked(refundWholeEventPayments).mock.calls[0][4]).toEqual(
      expect.objectContaining({ until: clock.startedAt + 22_000 }),
    );
    expect((revokeEndedSeatAccess as Mock).mock.calls[0][3]).toBe(
      clock.startedAt + 22_000,
    );
    expect(notifyAppointmentCancelled).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// The request budget, shared by both doors
// ═══════════════════════════════════════════════════════════════════════════════

describe.each([
  [
    "cancel",
    () => cancelHandler(makeCancelRequest("apt-1"), makeParams("apt-1")),
  ],
  [
    "reschedule",
    () =>
      rescheduleHandler(
        makeRescheduleRequest("apt-1", "CONSULTATION"),
        makeParams("apt-1"),
      ),
  ],
])("the %s door's request budget", (door, call) => {
  let mockTx: ReturnType<typeof makeMockTx>;
  let clock: ReturnType<typeof requestClock>;
  const OUT_OF_TIME = {
    error:
      "We couldn't finish this in time, so nothing was changed. Please try again in a moment.",
    code: "APPOINTMENT_BUSY",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockTx = makeMockTx();
    mockTx.appointment.findUnique.mockResolvedValue(
      makeConsultationAppointment(),
    );
    (prisma.appointment.findUnique as Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );
    clock = requestClock();
    sessionReadTakes(clock, 0);
  });

  it("sizes the write from what is left before its 16 s commit deadline, not a fixed wait and run", async () => {
    sessionReadTakes(clock, 5_000);

    const res = await call();

    expect(res.status).toBe(200);
    expect((prisma.$transaction as Mock).mock.calls[0][1]).toEqual({
      maxWait: 2_000,
      timeout: 9_000,
    });
  });

  it("refuses 423 with nothing changed when too little is left to commit, and opens no transaction", async () => {
    sessionReadTakes(clock, 14_001);

    const res = await call();

    expect(res.status).toBe(423);
    expect(await res.json()).toMatchObject(OUT_OF_TIME);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("a connection that arrives past the commit deadline writes nothing and answers the same 423", async () => {
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => {
        clock.now = clock.startedAt + 16_000;
        return callback(mockTx);
      },
    );

    const res = await call();

    expect(res.status).toBe(423);
    expect(await res.json()).toMatchObject(OUT_OF_TIME);
    expect(mockTx.consultation.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["rolled back past its timeout", "expired transaction"],
    [
      "never gave a connection",
      "Unable to start a transaction in the given time",
    ],
  ])(
    "a transaction Prisma %s answers the 423, not a 500",
    async (_what, text) => {
      (prisma.$transaction as Mock).mockRejectedValue(
        Object.assign(new Error(`Transaction API error: ${text}`), {
          code: "P2028",
        }),
      );

      const res = await call();

      expect(res.status).toBe(423);
      expect(await res.json()).toMatchObject(OUT_OF_TIME);
    },
  );

  it("reports a transaction cut for time once, as a warning under the door's own fingerprint, with Prisma's error", async () => {
    const cause = Object.assign(
      new Error("Transaction API error: expired transaction"),
      { code: "P2028" },
    );
    (prisma.$transaction as Mock).mockRejectedValue(cause);

    const res = await call();

    expect(res.status).toBe(423);
    expect(mockReportSentryError).toHaveBeenCalledTimes(1);
    expect(mockReportSentryError).toHaveBeenCalledWith(
      cause,
      expect.objectContaining({
        level: "warning",
        fingerprint: [door, "OUT_OF_TIME"],
      }),
    );
  });

  it("reports a write refused for want of time once, the same way", async () => {
    sessionReadTakes(clock, 14_001);

    const res = await call();

    expect(res.status).toBe(423);
    expect(mockReportSentryError).toHaveBeenCalledTimes(1);
    expect(mockReportSentryError).toHaveBeenCalledWith(
      expect.any(RequestBudgetSpentError),
      expect.objectContaining({
        level: "warning",
        fingerprint: [door, "OUT_OF_TIME"],
      }),
    );
  });

  it("reports nothing for a refusal that is not about time", async () => {
    (prisma.$transaction as Mock).mockRejectedValue(
      new Refusal({
        code: "NOT_NOW",
        httpStatus: 409,
        userMessage: "This booking can't be changed right now.",
      }),
    );

    const res = await call();

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_NOW");
    expect(mockReportSentryError).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Cleanup Tentative Slots
// ═══════════════════════════════════════════════════════════════════════════════

describe("cleanupTentativeOccurrences", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // #1319 wave 6 — the sweep releases holds inside prisma.$transaction so
    // the tombstone and its history rows land together; hand the callback the
    // same mocked client so the per-model mocks below keep applying.
    (prisma.$transaction as Mock).mockImplementation((arg: unknown) =>
      typeof arg === "function"
        ? (arg as (tx: typeof prisma) => unknown)(prisma)
        : Promise.all(arg as Promise<unknown>[]),
    );
  });

  it("should return success with 0 slots when none are stale", async () => {
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValue([]);

    const result = await cleanupTentativeOccurrences();

    expect(result.success).toBe(true);
    expect(result.slotsReleased).toBe(0);
    expect(result.appointmentsAffected).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it("should find and soft-cancel stale tentative slots", async () => {
    const staleSlots = [
      {
        id: "slot-1",
        appointmentId: "apt-1",
        startsAt: new Date("2025-01-01T10:00:00.000Z"),
        endsAt: new Date("2025-01-01T10:30:00.000Z"),
        isTentative: true,
        createdAt: new Date("2024-12-01T00:00:00.000Z"),
        updatedAt: new Date("2024-12-01T00:00:00.000Z"),
        appointment: {
          payments: [],
          consultation: {
            id: "cons-1",
            status: "PENDING",
            requestedBy: {
              user: { name: "Test User", email: "test@example.com" },
            },
          },
          mentorship: null,
        },
      },
    ];

    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValue(
      staleSlots,
    );
    (
      prisma.appointmentOccurrence as unknown as {
        updateManyAndReturn: Mock;
      }
    ).updateManyAndReturn.mockResolvedValue([{ id: "slot-1" }]);

    const result = await cleanupTentativeOccurrences();

    expect(result.success).toBe(true);
    expect(result.slotsReleased).toBe(1);
    expect(result.appointmentsAffected).toBe(1);
  });

  it("should count unique appointment IDs for appointmentsAffected", async () => {
    const staleSlots = [
      {
        id: "slot-1",
        appointmentId: "apt-1",
        startsAt: new Date(),
        endsAt: new Date(),
        isTentative: true,
        createdAt: new Date("2024-12-01"),
        updatedAt: new Date("2024-12-01"),
        appointment: { payments: [], consultation: null, mentorship: null },
      },
      {
        id: "slot-2",
        appointmentId: "apt-1", // same appointment
        startsAt: new Date(),
        endsAt: new Date(),
        isTentative: true,
        createdAt: new Date("2024-12-01"),
        updatedAt: new Date("2024-12-01"),
        appointment: { payments: [], consultation: null, mentorship: null },
      },
      {
        id: "slot-3",
        appointmentId: "apt-2", // different appointment
        startsAt: new Date(),
        endsAt: new Date(),
        isTentative: true,
        createdAt: new Date("2024-12-01"),
        updatedAt: new Date("2024-12-01"),
        appointment: { payments: [], consultation: null, mentorship: null },
      },
    ];

    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValue(
      staleSlots,
    );
    (
      prisma.appointmentOccurrence as unknown as {
        updateManyAndReturn: Mock;
      }
    ).updateManyAndReturn.mockResolvedValue([
      { id: "slot-1" },
      { id: "slot-2" },
      { id: "slot-3" },
    ]);

    const result = await cleanupTentativeOccurrences();

    expect(result.slotsReleased).toBe(3);
    expect(result.appointmentsAffected).toBe(2); // 2 unique appointments
  });

  it("should handle database errors gracefully", async () => {
    (prisma.appointmentOccurrence.findMany as Mock).mockRejectedValue(
      new Error("Connection lost"),
    );

    const result = await cleanupTentativeOccurrences();

    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("Connection lost");
    expect(result.slotsReleased).toBe(0);
  });

  it("should include timestamp in result", async () => {
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValue([]);

    const before = new Date().toISOString();
    const result = await cleanupTentativeOccurrences();
    const after = new Date().toISOString();

    expect(result.timestamp).toBeDefined();
    expect(result.timestamp >= before).toBe(true);
    expect(result.timestamp <= after).toBe(true);
  });

  it("should query for tentative slots with no successful payment", async () => {
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValue([]);

    await cleanupTentativeOccurrences();

    expect(prisma.appointmentOccurrence.findMany as Mock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isTentative: true,
          appointment: expect.objectContaining({
            payments: {
              none: {
                paymentStatus: "SUCCEEDED",
              },
            },
            AND: expect.arrayContaining([
              expect.objectContaining({
                OR: expect.arrayContaining([{ consultation: null }]),
              }),
            ]),
          }),
        }),
      }),
    );
  });

  it("should not write when no stale slots found", async () => {
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValue([]);

    await cleanupTentativeOccurrences();

    expect(
      (
        prisma.appointmentOccurrence as unknown as {
          updateManyAndReturn: Mock;
        }
      ).updateManyAndReturn,
    ).not.toHaveBeenCalled();
  });
});
