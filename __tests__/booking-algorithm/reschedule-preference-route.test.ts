/**
 * @vitest-environment node
 */

/**
 * POST /api/appointments/[id]/reschedule — the preference-only request (#1065).
 *
 * Releasing without naming a time used to write NO RescheduleRequest at all, so
 * a stated preference had nowhere to live. It now opens the same record with an
 * empty proposal, and three properties of that row are load-bearing:
 *
 *  1. It claims `openForAppointmentId`. That nullable-unique is the ONLY thing
 *     enforcing "at most one live reschedule per appointment", and the
 *     expert's request card, the withdraw route and occurrencesAllowReschedule
 *     all read that as given. A row that opted out could shadow a real proposal.
 *  2. It reports `rescheduleRequestId: null`. The caller reads that id as "your
 *     times were sent"; a preference names no times, and the auto-confirm pass
 *     keys off it too.
 *  3. It stores `releasedOccurrenceIds`, which is what the allocator later matches the
 *     preference on — not the appointment the row is filed against.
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
    appointment: { findUnique: vi.fn().mockResolvedValue(null) },
    dispute: { findFirst: vi.fn().mockResolvedValue(null) },
    idempotencyRecord: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    rescheduleRequest: { findUnique: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock("../../lib/novu/service", () => ({
  notifyAppointmentRescheduled: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/booking/reschedule-auto-confirm", () => ({
  tryAutoConfirmProposal: vi.fn().mockResolvedValue({ confirmed: false }),
}));

import "../fixtures/appointment-route-edges";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { tryAutoConfirmProposal } from "@/lib/booking/reschedule-auto-confirm";
import { POST as rescheduleHandler } from "@/app/api/appointments/[appointmentId]/reschedule/route";

const APPOINTMENT_ID = "apt-1";
const FUTURE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

function learnerSession() {
  return {
    user: {
      id: "learner-user",
      name: "John Doe",
      role: "LEARNER",
      expertProfileId: null,
      learnerProfileId: "ce-001",
    },
  };
}

/** The wrapper's two sessions; the preference is keyed by released row id. */
const SESSION_ROWS = [
  // `completionStatus` is `@default(SCHEDULED)` and non-nullable; whole-series
  // flows now filter on SLOT_RESCHEDULABLE_FROM so a delivered session cannot
  // brick the aggregate request, and an unset fixture reads as not-live.
  {
    id: "slot-1",
    appointmentId: APPOINTMENT_ID,
    startsAt: FUTURE,
    completionStatus: "SCHEDULED",
  },
  {
    id: "slot-2",
    appointmentId: APPOINTMENT_ID,
    startsAt: FUTURE,
    completionStatus: "SCHEDULED",
  },
];

/**
 * A two-session mentorship; both sessions are released together — both rows
 * live on the ONE wrapper.
 */
function mentorshipAppointment() {
  return {
    id: APPOINTMENT_ID,
    appointmentType: "MENTORSHIP",
    organizationId: null,
    occurrences: SESSION_ROWS,
    consultation: null,
    mentorship: {
      id: "sub-1",
      status: "APPROVED",
      mentorshipPlan: {
        title: "Test Plan",
        expertProfileId: "cp-001",
        expertProfile: {
          id: "cp-001",
          user: { id: "expert-user", name: "Dr. Smith" },
        },
      },
      requestedById: "ce-001",
      requestedBy: { id: "ce-001", user: { id: "learner-user" } },
    },
    webinar: null,
    class: null,
  };
}

let createdData: Record<string, unknown> | null = null;

function makeMockTx() {
  return {
    appointment: {
      findUnique: vi.fn().mockResolvedValue(mentorshipAppointment()),
    },
    // Each transition helper reads the from-status before its CAS and appends
    // one BookingStatusHistory row after it.
    mentorship: {
      findUnique: vi.fn().mockResolvedValue({ status: "APPROVED" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      count: vi.fn().mockResolvedValue(1),
    },
    consultation: {
      findUnique: vi.fn().mockResolvedValue({ status: "APPROVED" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    webinar: {
      findUnique: vi.fn().mockResolvedValue({ status: "SCHEDULED" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    class: {
      findUnique: vi.fn().mockResolvedValue({ status: "SCHEDULED" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    payment: { count: vi.fn().mockResolvedValue(0) },
    bookingStatusHistory: {
      create: vi.fn().mockResolvedValue({}),
      // The reschedule caps count past release acts.
      groupBy: vi.fn().mockResolvedValue([]),
    },
    appointmentOccurrence: {
      findMany: vi.fn().mockResolvedValue([]),
      // Each named session is held where it stands.
      updateMany: vi.fn(
        async ({ where }: { where: { id: { in: string[] } } }) => ({
          count: where.id.in.length,
        }),
      ),
    },
    rescheduleRequest: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(({ data }) => {
        createdData = data;
        return Promise.resolve({ id: "rr-1" });
      }),
    },
  };
}

function post(body: Record<string, unknown>, key?: string) {
  return new Request(
    `http://localhost/api/appointments/${APPOINTMENT_ID}/reschedule?type=MENTORSHIP`,
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
    },
  ) as never;
}

const params = { params: Promise.resolve({ appointmentId: APPOINTMENT_ID }) };

describe("reschedule route — preference without times", () => {
  let mockTx: ReturnType<typeof makeMockTx>;

  beforeEach(() => {
    vi.clearAllMocks();
    createdData = null;
    mockTx = makeMockTx();
    (getSession as Mock).mockResolvedValue(learnerSession());
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );
  });

  it("opens a request carrying the preference and no proposed times", async () => {
    const res = await rescheduleHandler(
      post({ preferredTimeOfDay: "MORNING", preferredDays: "WEEKDAYS" }),
      params,
    );

    expect(res.status).toBe(200);
    expect(mockTx.rescheduleRequest.create).toHaveBeenCalledTimes(1);

    // The enums round-trip exactly as the allocator will read them.
    expect(createdData?.preferredTimeOfDay).toBe("MORNING");
    expect(createdData?.preferredDays).toBe("WEEKDAYS");
    expect(createdData?.proposedTimes).toEqual({ create: [] });
  });

  it("claims the openForAppointmentId reservation like any other reschedule", async () => {
    await rescheduleHandler(post({ preferredTimeOfDay: "EVENING" }), params);

    // Load-bearing: this nullable-unique is the only guard behind "at most one
    // live reschedule per appointment", which four readers assume.
    expect(createdData?.openForAppointmentId).toBe(APPOINTMENT_ID);
  });

  it("stores every released occurrence of the wrapper", async () => {
    await rescheduleHandler(post({ preferredDays: "WEEKENDS" }), params);

    // This is what the allocator matches the preference on: every row the
    // whole-series move names, or a later session loses the preference.
    expect(createdData?.releasedOccurrenceIds).toEqual(["slot-1", "slot-2"]);
  });

  it("reports no rescheduleRequestId and never tries to auto-confirm", async () => {
    const res = await rescheduleHandler(
      post({ preferredTimeOfDay: "MORNING" }),
      params,
    );
    const body = await res.json();

    // The caller reads this id as "your requested time has been sent"; nothing
    // was requested, so it must stay null and the message must be the ordinary
    // release copy.
    expect(body.rescheduleRequestId).toBeNull();
    expect(body.message).toMatch(/keep their times until new ones are set/);
    expect(tryAutoConfirmProposal).not.toHaveBeenCalled();
  });

  it("'any time works' still opens a preference-only request, so the move can expire or be withdrawn", async () => {
    const res = await rescheduleHandler(post({}), params);

    expect(res.status).toBe(200);
    expect(mockTx.rescheduleRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          openForAppointmentId: "apt-1",
          preferredTimeOfDay: undefined,
          preferredDays: undefined,
          proposedTimes: { create: [] },
        }),
      }),
    );
    expect((await res.json()).rescheduleRequestId).toBeNull();
  });

  it("rejects a preference value outside the enum", async () => {
    const res = await rescheduleHandler(
      post({ preferredTimeOfDay: "LATE_NIGHT" }),
      params,
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("INVALID_PROPOSAL");
    expect(mockTx.rescheduleRequest.create).not.toHaveBeenCalled();
  });
});

describe("reschedule route — a run that takes over a crashed one", () => {
  const KEY = "reschedule-key-1";
  const half = 30 * 60 * 1000;
  const picked = Math.ceil(FUTURE.getTime() / half) * half;
  const PICKED = [
    {
      startsAt: new Date(picked).toISOString(),
      endsAt: new Date(picked + half).toISOString(),
    },
  ];
  let mockTx: ReturnType<typeof makeMockTx>;
  const db = prisma as unknown as {
    idempotencyRecord: { create: Mock };
    rescheduleRequest: { findUnique: Mock };
    appointment: { findUnique: Mock };
  };
  /** The request the first run opened before it stopped. */
  const opened = (status: string, proposedTimes = 0) => ({
    status,
    expiresAt: FUTURE,
    releasedOccurrenceIds: ["slot-1", "slot-2"],
    releasedSessions: [
      { ordinal: 1, startsAt: FUTURE.toISOString() },
      { ordinal: 2, startsAt: FUTURE.toISOString() },
    ],
    _count: { proposedTimes },
    appointment: { consultationId: null, mentorshipId: "sub-1", trial: null },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockTx = makeMockTx();
    (getSession as Mock).mockResolvedValue(learnerSession());
    (prisma.$transaction as Mock).mockImplementation(
      async (callback: (tx: unknown) => unknown) => callback(mockTx),
    );
    db.rescheduleRequest.findUnique.mockResolvedValue(null);
  });

  it("the request takes the operation's own id, so a second run can find it", async () => {
    await rescheduleHandler(
      post({ preferredTimeOfDay: "MORNING" }, KEY),
      params,
    );

    const { id } = db.idempotencyRecord.create.mock.calls[0][0].data;
    expect(id).toEqual(expect.any(String));
    expect(createdData).toMatchObject({ id });
  });

  it("finishes from the request already opened and touches no session again", async () => {
    db.rescheduleRequest.findUnique.mockResolvedValue(
      opened("PENDING_REVIEW", 1),
    );
    const res = await rescheduleHandler(
      post({ proposedSlots: PICKED }, KEY),
      params,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      rescheduleType: "entire_booking",
      sessionsAffected: 2,
    });
    expect(mockTx.rescheduleRequest.create).not.toHaveBeenCalled();
    expect(mockTx.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
    // The auto-confirm the first run never reached still runs.
    const { id } = db.idempotencyRecord.create.mock.calls[0][0].data;
    expect(tryAutoConfirmProposal).toHaveBeenCalledWith(
      id,
      "mentorship",
      "sub-1",
      expect.anything(),
    );
  });

  it("reports the move the first run already confirmed, without confirming it twice", async () => {
    db.rescheduleRequest.findUnique.mockResolvedValue(
      opened("AUTO_ACCEPTED", 1),
    );
    const res = await rescheduleHandler(
      post({ proposedSlots: PICKED }, KEY),
      params,
    );

    expect(await res.json()).toMatchObject({
      autoConfirmed: true,
      outcome: "AUTO_CONFIRMED",
    });
    expect(tryAutoConfirmProposal).not.toHaveBeenCalled();
  });

  it("refuses once that request has been answered, and opens no second one", async () => {
    db.rescheduleRequest.findUnique.mockResolvedValue(opened("WITHDRAWN"));
    const res = await rescheduleHandler(post({}, KEY), params);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PROPOSAL_NOT_OPEN");
    expect(mockTx.rescheduleRequest.create).not.toHaveBeenCalled();
  });
});
