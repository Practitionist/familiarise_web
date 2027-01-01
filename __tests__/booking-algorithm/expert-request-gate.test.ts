/**
 * @vitest-environment node
 */

/**
 * the expert-side gate on POST /api/scheduling/request-for-approval:
 * a paused profile answers 409 EXPERT_PAUSED before any lock; a profile at
 * its open-request cap answers 409 EXPERT_AT_CAPACITY from a count taken
 * inside the slot lock; below the cap the request is created (201).
 *
 * Collaborators are boundary-mocked: auth, the limiter, the locks, the
 * validator, the notifiers. What is under test is the gate and its codes.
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

// The database's host-time locks are pinned in host-time-locks.test.ts.
vi.mock("../../lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: vi.fn(async () => undefined),
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: { id: "user_learner", onboardingCompleted: true } };
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  requestApprovalLimiter: {},
}));
vi.mock("../../lib/profiles/ensure-learner-profile", () => ({
  ensureLearnerProfile: vi.fn(async () => undefined),
}));
const mockLockSlotBooking = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      key: "slot",
    };
  }),
);
const mockLockRequestCap = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      key: "request-cap",
    };
  }),
);
const mockLockLearnerBooking = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      key: "learner",
    };
  }),
);
const mockRenewRequestCap = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
const MOCK_LOCK_BUDGET = vi.hoisted(() => ({ deadlineAt: 1 }));
vi.mock("../../utils/appointmentlock", () => ({
  lockSlotBatch: (...a: unknown[]) => mockLockSlotBooking(...(a as [])),
  unlockSlotInterval: vi.fn(async () => undefined),
  lockLearnerBooking: (...a: unknown[]) => mockLockLearnerBooking(...(a as [])),
  unlockLearnerBooking: vi.fn(async () => undefined),
  renewLearnerBooking: vi.fn(async () => undefined),
  lockRequestCap: (...a: unknown[]) => mockLockRequestCap(...(a as [])),
  renewRequestCap: (...a: unknown[]) => mockRenewRequestCap(...(a as [])),
  unlockRequestCap: vi.fn(async () => undefined),
  requestLockBudget: () => MOCK_LOCK_BUDGET,
  BookingLockUnavailableError: class extends Error {},
  LearnerBookingBusyError: class LearnerBookingBusyError extends Error {},
  LockContentionError: class extends Error {},
  RequestCapBusyError: class extends Error {
    readonly httpStatus = 409;
    readonly code = "REQUEST_CAP_BUSY";
  },
}));
const mockCheckSlotAvailability = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      isValid: true,
      errors: [] as string[],
      warnings: [] as string[],
      conflicts: [] as { otherParty: { userId: string } | null }[],
    };
  }),
);
vi.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ScheduleValidationService: class {
    checkSlotAvailability = (...a: unknown[]) =>
      mockCheckSlotAvailability(...(a as []));
  },
}));
vi.mock(
  "../../lib/booking/allocation/coverage",
  async () =>
    await vi.importActual<typeof import("../fixtures/request-door-hours")>(
      "../fixtures/request-door-hours",
    ),
);
vi.mock("../../lib/novu", () => ({}));
// The expert's notices: prepared before the transaction, staged inside it.
const PREPARED_NOTICES = vi.hoisted(() => ({
  bells: [],
  emails: { prepared: {}, screened: [] },
}));
const STAGED_NOTICES = vi.hoisted(() => ({
  bells: [{ id: "bell_1" }],
  emails: [{ staged: { id: "mail_1" } }],
}));
const mockPrepareNotices = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => PREPARED_NOTICES),
);
const mockStageNotices = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => STAGED_NOTICES),
);
vi.mock("../../lib/booking/request-notices", () => ({
  prepareNewRequestNotices: (...a: unknown[]) => mockPrepareNotices(...a),
  stageNewRequestNotices: (...a: unknown[]) => mockStageNotices(...a),
}));
const mockFlush = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: (...a: unknown[]) => mockFlush(...a),
}));
vi.mock("../../lib/novu/workflows", async () => ({
  ...(await vi.importActual<typeof import("../../lib/novu/workflows")>(
    "../../lib/novu/workflows",
  )),
  notificationScope: () => ({ organizationId: null, scope: "personal" }),
}));
// The route imports the stale-request sweep for its window constant, and the
// sweep's nudge pass (#1703) pulls the Novu service and outbox.
vi.mock("../../lib/novu/service", () => ({}));
vi.mock("../../lib/novu/outbox", () => ({ deriveTransactionId: vi.fn() }));
vi.mock("../../lib/novu/resolve-href", () => ({ scopedHref: () => "/x" }));
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { REQUEST: 1 },
  sendNewBookingRequestEmail: vi.fn(async function () {
    return { success: true };
  }),
}));
vi.mock("../../lib/booking/transitions", () => ({
  RESCHEDULE_OPEN_STATUSES: undefined,
  appendCreationHistory: vi.fn(async () => undefined),
}));
vi.mock("../../lib/booking/participants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/booking/participants")>()),
  recordParticipants: vi.fn(async () => undefined),
}));
// The expiry sweep the route's module imports ends Stream access; no case here reaches it.
vi.mock("../../lib/stream/access-revocation", () => ({
  revokeEndedSeatAccess: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const mockConsultationCount = vi.hoisted(() => vi.fn(async () => 0));
const mockMentorshipCount = vi.hoisted(() => vi.fn(async () => 0));
const mockTrialCount = vi.hoisted(() => vi.fn(async () => 0));
const mockProfile = await vi.hoisted(async () => {
  const { requestDoorProfile } = await import("../fixtures/request-door-db");
  return requestDoorProfile();
});
/** The sponsoring organisation and the requester's membership in it, as each read finds them. */
const mockSponsor: {
  org: { canSponsor: boolean; status: string } | null;
  membership: { status: string; persona: string | null } | null;
} = vi.hoisted(() => ({ org: null, membership: null }));
vi.mock("../../lib/prisma", async () => ({
  __esModule: true,
  default: (
    await vi.importActual<typeof import("../fixtures/request-door-db")>(
      "../fixtures/request-door-db",
    )
  ).requestDoorDb(
    () => mockProfile,
    {
      consultation: (...a: unknown[]) => mockConsultationCount(...(a as [])),
      mentorship: (...a: unknown[]) => mockMentorshipCount(...(a as [])),
      trial: (...a: unknown[]) => mockTrialCount(...(a as [])),
    },
    {
      organization: { findUnique: async () => mockSponsor.org },
      orgMembership: { findUnique: async () => mockSponsor.membership },
    },
  ),
}));

/** The arguments each lead check and cap count received, in order. */
const mockLeadCalls: unknown[][] = vi.hoisted(() => []);
const mockCapCalls: unknown[][] = vi.hoisted(() => []);
vi.mock("../../lib/booking/lead-time", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/booking/lead-time")
  >("../../lib/booking/lead-time");
  return {
    ...actual,
    assertRequestLeadFits: (
      ...a: Parameters<typeof actual.assertRequestLeadFits>
    ) => {
      mockLeadCalls.push(a);
      return actual.assertRequestLeadFits(...a);
    },
  };
});
vi.mock("../../lib/booking/request-caps", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/booking/request-caps")
  >("../../lib/booking/request-caps");
  return {
    ...actual,
    capacityRefusal: (...a: Parameters<typeof actual.capacityRefusal>) => {
      mockCapCalls.push(a);
      return actual.capacityRefusal(...a);
    },
  };
});

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { POST } from "../../app/api/scheduling/request-for-approval/route";
import { PROFILE_WITH_USER_SELECT } from "../../lib/booking/list-selects";
import { AllocationConflictError } from "../../utils/scheduling-engine/errors";
import { freezeDateAt } from "../fixtures/frozen-date";
import { closingAccountRead } from "../fixtures/closing-account";
import { isOrganisationRowLock } from "../fixtures/organisation-row-lock";
import { assertSlotsStillPublished } from "../../lib/booking/allocation/coverage";
import {
  expectNoBareProfile,
  valuesAtKey,
} from "../fixtures/expert-projection";

const mockedPrisma = prisma as unknown as {
  consultation: { create: Mock; findUnique: Mock };
  appointment: { findMany: Mock };
  $executeRaw: Mock;
  $queryRaw: Mock;
};

function request(
  startsAt = "2030-01-01T10:00:00.000Z",
  headers: Record<string, string> = {},
  body: Record<string, unknown> = {},
) {
  return new NextRequest("https://x.test/api/scheduling/request-for-approval", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      expertProfileId: "cp_1",
      consultationPlanId: "plan_1",
      startsAt,
      endsAt: "2030-01-01T11:00:00.000Z",
      availabilityWindowWeeklyId: "aw_1",
      ...body,
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // The 2030 fixtures sit a few weeks ahead, inside the booking horizon.
  freezeDateAt("2029-12-10T00:00:00.000Z");
  vi.spyOn(console, "log").mockImplementation(() => {});
  mockProfile.isAcceptingRequests = true;
  mockProfile.bookingMode = "REQUEST";
  mockProfile.maxOpenRequests = null;
  mockSponsor.org = { canSponsor: true, status: "ACTIVE" };
  mockSponsor.membership = { status: "ACTIVE", persona: "LEARNER" };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("expert request gate", () => {
  it("paused → 409 EXPERT_PAUSED before any lock", async () => {
    mockProfile.isAcceptingRequests = false;
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("EXPERT_PAUSED");
    expect(mockLockSlotBooking).not.toHaveBeenCalled();
  });

  it("a learner whose account is being erased sends no request → 409 ACCOUNT_CLOSING", async () => {
    const standing = mockedPrisma.$queryRaw.getMockImplementation();
    mockedPrisma.$queryRaw.mockImplementation(closingAccountRead(standing));
    const res = await POST(request());
    mockedPrisma.$queryRaw.mockImplementation(standing ?? (async () => []));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ACCOUNT_CLOSING");
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });

  it("an instant-booking expert takes no request → 409 REQUEST_NOT_OFFERED", async () => {
    mockProfile.bookingMode = "INSTANT";
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "REQUEST_NOT_OFFERED",
      error:
        "This expert takes instant bookings. Pick a free time and continue to checkout.",
    });
    expect(mockLockSlotBooking).not.toHaveBeenCalled();
  });

  it("a switch to instant booking while the request waits for its lock → 409, nothing written", async () => {
    mockLockRequestCap.mockImplementationOnce(async () => {
      mockProfile.bookingMode = "INSTANT";
      return { key: "request-cap" };
    });
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("REQUEST_NOT_OFFERED");
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });

  it("a pause committed while the request waits for its lock → 409 EXPERT_PAUSED, nothing written", async () => {
    mockLockRequestCap.mockImplementationOnce(async () => {
      mockProfile.isAcceptingRequests = false;
      return { key: "request-cap" };
    });
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("EXPERT_PAUSED");
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });

  it("a cap lowered while the request waits is the cap that decides", async () => {
    mockLockRequestCap.mockImplementationOnce(async () => {
      mockProfile.maxOpenRequests = 1;
      return { key: "request-cap" };
    });
    // The per-learner count answers first (0), then the expert count.
    mockConsultationCount.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("EXPERT_AT_CAPACITY");
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });

  it("at cap → 409 EXPERT_AT_CAPACITY, counted inside the slot lock", async () => {
    mockProfile.maxOpenRequests = 3;
    // The per-learner count answers first (0), then the expert count.
    mockConsultationCount.mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    mockMentorshipCount.mockResolvedValueOnce(1);
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("EXPERT_AT_CAPACITY");
    expect(mockLockSlotBooking).toHaveBeenCalledTimes(1);
    // The expert count runs under the expert's request-cap lock and after
    // the slot batch, inside the insert's own transaction.
    expect(mockLockRequestCap.mock.calls[0][0]).toBe("cp_1");
    expect(mockConsultationCount.mock.invocationCallOrder[1]).toBeGreaterThan(
      mockLockSlotBooking.mock.invocationCallOrder[0],
    );
  });

  it("counts real submitted requests, never checkout holds or trials", async () => {
    mockProfile.maxOpenRequests = 3;
    mockConsultationCount.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    mockMentorshipCount.mockResolvedValueOnce(2);
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("EXPERT_AT_CAPACITY");
    const calls = mockConsultationCount.mock.calls as unknown as Array<
      [{ where: Record<string, unknown> }]
    >;
    const expertCount = calls[1][0];
    expect(expertCount.where).toMatchObject({
      status: "PENDING",
      bookingSource: "REQUEST_SUBMITTED",
    });
    expect(mockTrialCount).not.toHaveBeenCalled();
  });

  it("answers the learner's own cap with a typed code and plain copy", async () => {
    mockConsultationCount.mockResolvedValueOnce(3);
    const res = await POST(request());
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.code).toBe("REQUEST_CAP_REACHED");
    expect(body.error).not.toMatch(/limit \d/);
  });

  it("a time outside the published hours → 400 OUTSIDE_AVAILABILITY, nothing written", async () => {
    vi.mocked(assertSlotsStillPublished).mockRejectedValueOnce(
      new AllocationConflictError("shrunk", "AVAILABILITY_CHANGED"),
    );
    const res = await POST(request());
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("OUTSIDE_AVAILABILITY");
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });

  // An Availability save gives every row a new id, so a time picked just
  // before one names a row that is gone. The fixture database has no
  // availability tables: a lookup of the named row would fail the request.
  it.each([
    ["weekly", { availabilityWindowWeeklyId: "row_before_save" }],
    [
      "custom",
      {
        availabilityWindowWeeklyId: undefined,
        availabilityWindowCustomId: "row_before_save",
      },
    ],
  ])(
    "a published time sent with a %s row id the latest save replaced → 201",
    async (_kind, ids) => {
      expect(prisma).not.toHaveProperty("availabilityWindowWeekly");
      expect(prisma).not.toHaveProperty("availabilityWindowCustom");
      const res = await POST(request(undefined, {}, ids));
      expect(res.status).toBe(201);
      expect(mockedPrisma.consultation.create).toHaveBeenCalledTimes(1);
    },
  );

  it("below cap → 201", async () => {
    mockProfile.maxOpenRequests = 3;
    mockConsultationCount.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    mockMentorshipCount.mockResolvedValueOnce(1);
    const res = await POST(request());
    expect(res.status).toBe(201);
  });
});

// #1583 B-P1-06 / E-P1-03 — the Zod edge refuses off-grid and too-soon
// starts with a typed code, and the in-lock check sees the learner too.
describe("request-for-approval learner time", () => {
  it("takes the requester's own time with the expert's, in the write transaction", async () => {
    const { lockHostTimeInTx } =
      (await import("../../lib/booking/allocation/host-time-locks")) as {
        lockHostTimeInTx: Mock;
      };
    const res = await POST(request());
    expect(res.status).toBe(201);
    expect(lockHostTimeInTx.mock.calls[0][3]).toEqual([
      {
        userId: "user_learner",
        startsAt: "2030-01-01T10:00:00.000Z",
        endsAt: "2030-01-01T11:00:00.000Z",
      },
    ]);
  });
});

describe("request-for-approval lock tiers", () => {
  it("passes one deadline to the cap, learner and slot tiers", async () => {
    await POST(request());
    expect(mockLockRequestCap.mock.calls[0]).toEqual([
      "cp_1",
      undefined,
      MOCK_LOCK_BUDGET,
    ]);
    expect(mockLockLearnerBooking.mock.calls[0][2]).toBe(MOCK_LOCK_BUDGET);
    expect(mockLockSlotBooking.mock.calls[0][2]).toBe(MOCK_LOCK_BUDGET);
  });

  it("a cap lease lost before the write → the cap's busy 409, nothing written", async () => {
    const { RequestCapBusyError } = await import("../../utils/appointmentlock");
    mockRenewRequestCap.mockRejectedValueOnce(new RequestCapBusyError());
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("REQUEST_CAP_BUSY");
    expect(mockRenewRequestCap).toHaveBeenCalledWith({ key: "request-cap" });
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });

  it("a learner key held by another booking → 409 with a retry, never a 500", async () => {
    const { LearnerBookingBusyError } =
      await import("../../utils/appointmentlock");
    mockLockLearnerBooking.mockRejectedValueOnce(new LearnerBookingBusyError());
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect((await res.json()).retryAfter).toBe(30);
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });
});

describe("request-for-approval slot edge (#1583)", () => {
  it("10:07Z → 400 SLOT_NOT_ON_GRID before any lock", async () => {
    const res = await POST(request("2030-01-01T10:07:00.000Z"));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("SLOT_NOT_ON_GRID");
    expect(mockLockSlotBooking).not.toHaveBeenCalled();
  });

  it("two minutes ahead → 400 SLOT_TOO_SOON", async () => {
    // A frozen clock: 09:58Z against a 10:00Z grid start is two minutes
    // ahead — inside the 15-minute lead — and never in the past.
    vi.useFakeTimers({ now: new Date("2030-01-01T09:58:00.000Z") });
    try {
      const res = await POST(request("2030-01-01T10:00:00.000Z"));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("SLOT_TOO_SOON");
    } finally {
      vi.useRealTimers();
    }
  });

  it("types the learner's own session at that time as 409 SLOT_TAKEN", async () => {
    mockedPrisma.appointment.findMany.mockResolvedValueOnce([
      {
        webinarId: null,
        classId: null,
        participants: [
          { userId: "user_learner", role: "LEARNER", status: "CONFIRMED" },
        ],
        occurrences: [
          {
            appointmentId: "apt_own",
            startsAt: new Date("2030-01-01T10:00:00.000Z"),
            endsAt: new Date("2030-01-01T11:00:00.000Z"),
            meeting: null,
          },
        ],
      },
    ]);
    const res = await POST(request());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("SLOT_TAKEN");
    expect(body.error).toMatch(/already have a session/);
    expect(body.details).toBeUndefined();
  });
});

// The created consultation is echoed to the learner, so the expert is the public projection.
describe("request-for-approval expert projection", () => {
  it("creates the consultation with PROFILE_WITH_USER_SELECT and no bare profile", async () => {
    const res = await POST(request());
    expect(res.status).toBe(201);
    const args = mockedPrisma.consultation.create.mock.calls[0][0];
    expectNoBareProfile(args);
    expect(valuesAtKey(args, "expertProfile")).toEqual([
      PROFILE_WITH_USER_SELECT,
    ]);
  });
});

describe("request-for-approval expert notices", () => {
  it("stages the notices in the request's transaction, keyed by the request, and sends them after the commit", async () => {
    const transaction = (mockedPrisma as unknown as { $transaction: Mock })
      .$transaction;
    // A transaction client distinct from the global one, with the same models.
    const tx: unknown = Object.create(mockedPrisma);
    transaction.mockImplementationOnce(
      async (fn: (client: unknown) => unknown) => fn(tx),
    );

    const res = await POST(request());
    expect(res.status).toBe(201);

    // Read and rendered before the transaction opens; staged on its client.
    expect(mockPrepareNotices.mock.invocationCallOrder[0]).toBeLessThan(
      transaction.mock.invocationCallOrder[0],
    );
    expect(mockPrepareNotices.mock.calls[0][0]).toMatchObject({
      expertUserId: "user_expert",
      planTitle: "Plan",
      organizationId: null,
    });
    expect(mockStageNotices).toHaveBeenCalledTimes(1);
    // Written on the transaction's client, never the global one.
    const [client, requestId, prepared] = mockStageNotices.mock.calls[0];
    expect(client).toBe(tx);
    expect(client).not.toBe(mockedPrisma);
    expect(requestId).toBe("req_1");
    expect(prepared).toBe(PREPARED_NOTICES);
    expect(mockFlush.mock.calls[0][0]).toMatchObject({
      bells: STAGED_NOTICES.bells,
      emails: [
        { rows: STAGED_NOTICES.emails, emailType: "NEW_BOOKING_REQUEST" },
      ],
    });
  });

  it("a refused request stages and sends nothing", async () => {
    mockProfile.maxOpenRequests = 1;
    mockConsultationCount.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect(mockStageNotices).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });
});

describe("request-for-approval Idempotency-Key", () => {
  const SLOT = "2030-01-01T10:00:00.000Z";
  const original = () => ({
    id: "req_original",
    consultationPlanId: "plan_1",
    requestedBy: { userId: "user_learner", user: { name: "Sam" } },
    appointment: {
      occurrences: [
        {
          startsAt: new Date(SLOT),
          endsAt: new Date("2030-01-01T11:00:00.000Z"),
          deletedAt: null,
        },
      ],
    },
  });

  it("a replay with the same key returns the original request and creates nothing", async () => {
    mockedPrisma.consultation.findUnique.mockResolvedValueOnce(original());
    const res = await POST(
      request(SLOT, { "Idempotency-Key": "rq_attempt_1" }),
    );
    expect(res.status).toBe(201);
    expect((await res.json()).data.id).toBe("req_original");
    expect(mockedPrisma.consultation.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { requestIdempotencyKey: "rq_attempt_1" },
      }),
    );
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
    expect(mockLockSlotBooking).not.toHaveBeenCalled();
    // The first submit staged the expert's notices; a replay sends nothing again.
    expect(mockStageNotices).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it("the same key with another time is refused, not replayed", async () => {
    mockedPrisma.consultation.findUnique.mockResolvedValueOnce(original());
    const res = await POST(
      request("2030-01-01T10:30:00.000Z", {
        "Idempotency-Key": "rq_attempt_1",
      }),
    );
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });

  it("the same key with another sponsoring organisation is refused, not replayed", async () => {
    mockedPrisma.consultation.findUnique.mockResolvedValueOnce(original());
    const res = await POST(
      new NextRequest("https://x.test/api/scheduling/request-for-approval", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "rq_attempt_1",
        },
        body: JSON.stringify({
          expertProfileId: "cp_1",
          consultationPlanId: "plan_1",
          startsAt: SLOT,
          endsAt: "2030-01-01T11:00:00.000Z",
          availabilityWindowWeeklyId: "aw_1",
          organizationId: "org_1",
        }),
      }),
    );
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("a different key creates a new request that carries its key", async () => {
    const res = await POST(
      request(SLOT, { "Idempotency-Key": "rq_attempt_2" }),
    );
    expect(res.status).toBe(201);
    expect(
      mockedPrisma.consultation.create.mock.calls[0][0].data
        .requestIdempotencyKey,
    ).toBe("rq_attempt_2");
  });

  describe("with the submitted request stored", () => {
    /** The fingerprint the route stores for `request(SLOT)`. */
    async function storedFingerprint(): Promise<string> {
      await POST(request(SLOT, { "Idempotency-Key": "rq_stored_1" }));
      const stored =
        mockedPrisma.consultation.create.mock.calls[0][0].data
          .requestFingerprint;
      expect(stored).toMatch(/^[0-9a-f]{64}$/);
      mockedPrisma.consultation.create.mockClear();
      return stored;
    }
    const replaced = (requestFingerprint: string) => ({
      ...original(),
      requestFingerprint,
      // The expert placed the session at another time since.
      appointment: {
        occurrences: [
          {
            startsAt: new Date("2030-01-03T09:00:00.000Z"),
            endsAt: new Date("2030-01-03T10:00:00.000Z"),
            deletedAt: null,
          },
        ],
      },
    });

    it.each([
      ["before", (fp: string) => ({ ...original(), requestFingerprint: fp })],
      ["after", replaced],
    ])(
      "a same-key retry replays 201 %s the expert re-places the time",
      async (_when, row) => {
        const fp = await storedFingerprint();
        mockedPrisma.consultation.findUnique.mockResolvedValueOnce(row(fp));
        const res = await POST(
          request(SLOT, { "Idempotency-Key": "rq_stored_1" }),
        );
        expect(res.status).toBe(201);
        expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
      },
    );

    it("the same key with a genuinely different window still answers 422", async () => {
      const fp = await storedFingerprint();
      mockedPrisma.consultation.findUnique.mockResolvedValueOnce(replaced(fp));
      const res = await POST(
        request("2030-01-01T10:30:00.000Z", {
          "Idempotency-Key": "rq_stored_1",
        }),
      );
      expect(res.status).toBe(422);
      expect((await res.json()).code).toBe("IDEMPOTENCY_KEY_REUSED");
    });
  });
});

describe("request-for-approval decision time", () => {
  it("the cap count reads the open requests at the time the lead was decided", async () => {
    mockLeadCalls.length = 0;
    mockCapCalls.length = 0;
    mockProfile.maxOpenRequests = 3;

    const res = await POST(request());

    expect(res.status).toBe(201);
    // The early check, then the one inside the transaction.
    expect(mockLeadCalls).toHaveLength(2);
    const decidedAt = mockLeadCalls[1][2];
    expect(decidedAt).toBeInstanceOf(Date);
    expect(mockCapCalls).toHaveLength(1);
    expect(mockCapCalls[0][2]).toBe(decidedAt);
  });
});

describe("request-for-approval sponsoring organisation", () => {
  const SLOT = "2030-01-01T10:00:00.000Z";
  const LEAD_EDGE_MS = Date.parse(SLOT) - 2 * 3_600_000;
  const sponsored = () => request(SLOT, {}, { organizationId: "org_1" });

  /** Runs `onGranted` when the organisation's row lock is granted, as a wait behind a settings save ends. */
  function whenOrganisationRowIsGranted(onGranted: () => void) {
    mockedPrisma.$executeRaw.mockImplementation(
      async (...statement: unknown[]) => {
        if (isOrganisationRowLock(statement, "org_1")) onGranted();
        return 0;
      },
    );
  }

  afterEach(() => {
    mockedPrisma.$executeRaw.mockImplementation(async () => 0);
  });

  it("a sponsored request that waits for its organisation's row past the lead is refused as too soon, nothing held or staged", async () => {
    freezeDateAt(new Date(LEAD_EDGE_MS - 1_000).toISOString());
    // The settings save holding the row commits two seconds later.
    whenOrganisationRowIsGranted(() => vi.setSystemTime(LEAD_EDGE_MS + 1_000));

    const res = await POST(sponsored());

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("REQUEST_TOO_SOON");
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
    expect(mockStageNotices).not.toHaveBeenCalled();
  });

  it.each([
    [
      "stopped sponsoring",
      () => {
        mockSponsor.org = { canSponsor: false, status: "ACTIVE" };
      },
      403,
      undefined,
    ],
    [
      "was suspended",
      () => {
        mockSponsor.org = { canSponsor: true, status: "SUSPENDED" };
      },
      403,
      undefined,
    ],
    [
      "was deleted",
      () => {
        mockSponsor.org = null;
        mockSponsor.membership = null;
      },
      403,
      undefined,
    ],
    [
      "removed the member",
      () => {
        mockSponsor.membership = { status: "REMOVED", persona: "LEARNER" };
      },
      403,
      undefined,
    ],
    [
      "made the member an expert",
      () => {
        mockSponsor.membership = { status: "ACTIVE", persona: "EXPERT" };
      },
      409,
      "SPONSOR_SEAT_ROLE",
    ],
  ])(
    "an organisation that %s while the request waited for its row sponsors nothing",
    async (_change, committed, status, code) => {
      whenOrganisationRowIsGranted(committed);

      const res = await POST(sponsored());

      expect(res.status).toBe(status);
      expect((await res.json()).code).toBe(code);
      expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
      expect(mockStageNotices).not.toHaveBeenCalled();
    },
  );

  it("a sponsored request whose organisation is unchanged is created with it", async () => {
    const res = await POST(sponsored());

    expect(res.status).toBe(201);
    expect(
      mockedPrisma.consultation.create.mock.calls[0][0].data.appointment.create
        .organizationId,
    ).toBe("org_1");
  });

  it("a request with no organisation locks no organisation row", async () => {
    const res = await POST(request(SLOT));

    expect(res.status).toBe(201);
    expect(
      mockedPrisma.$executeRaw.mock.calls.some(([pieces]) =>
        (pieces as string[]).join("").includes("organizations"),
      ),
    ).toBe(false);
  });
});
