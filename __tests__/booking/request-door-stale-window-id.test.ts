/**
 * @jest-environment node
 */

/**
 * The request door checks the picked time against the hours published now, not
 * against the availability row id it was sent: every Availability save gives
 * the rows new ids, so a time picked just before a save still names an old one.
 *
 * The published-hours check is the real one, reading the fixture's custom rows;
 * the other collaborators are boundary-mocked as in consultant-request-gate.
 */

import { requestDoorProfile } from "../fixtures/request-door-db";

// The database's host-time locks are pinned in host-time-locks.test.ts.
jest.mock("../../lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: jest.fn(async () => undefined),
}));
jest.mock("../../lib/auth-server", () => ({
  getSession: jest.fn(async () => ({ user: { id: "user_consultee" } })),
}));
jest.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: jest.fn(async () => null),
  requestApprovalLimiter: {},
}));
jest.mock("../../lib/profiles/ensure-consultee-profile", () => ({
  ensureConsulteeProfile: jest.fn(async () => undefined),
}));
const mockLockSlotBooking = jest.fn(async (..._args: unknown[]) => ({
  key: "slot",
}));
const mockLockRequestCap = jest.fn(async (..._args: unknown[]) => ({
  key: "request-cap",
}));
const mockLockConsulteeBooking = jest.fn(async (..._args: unknown[]) => ({
  key: "consultee",
}));
const mockRenewRequestCap = jest.fn(async (..._args: unknown[]) => undefined);
const MOCK_LOCK_BUDGET = { deadlineAt: 1 };
jest.mock("../../utils/appointmentlock", () => ({
  lockSlotBatch: (...a: unknown[]) => mockLockSlotBooking(...(a as [])),
  unlockSlotInterval: jest.fn(async () => undefined),
  lockConsulteeBooking: (...a: unknown[]) =>
    mockLockConsulteeBooking(...(a as [])),
  unlockConsulteeBooking: jest.fn(async () => undefined),
  renewConsulteeBooking: jest.fn(async () => undefined),
  lockRequestCap: (...a: unknown[]) => mockLockRequestCap(...(a as [])),
  renewRequestCap: (...a: unknown[]) => mockRenewRequestCap(...(a as [])),
  unlockRequestCap: jest.fn(async () => undefined),
  requestLockBudget: () => MOCK_LOCK_BUDGET,
  BookingLockUnavailableError: class extends Error {},
  ConsulteeBookingBusyError: class ConsulteeBookingBusyError extends Error {},
  LockContentionError: class extends Error {},
  RequestCapBusyError: class extends Error {
    readonly httpStatus = 409;
    readonly code = "REQUEST_CAP_BUSY";
  },
}));
const mockCheckSlotAvailability = jest.fn(async () => ({
  isValid: true,
  errors: [] as string[],
  warnings: [] as string[],
  conflicts: [] as { otherParty: { userId: string } | null }[],
}));
jest.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ScheduleValidationService: class {
    checkSlotAvailability = (...a: unknown[]) =>
      mockCheckSlotAvailability(...(a as []));
  },
}));
jest.mock("../../lib/novu", () => ({}));
// The expert's notices: prepared before the transaction, staged inside it.
const PREPARED_NOTICES = { bells: [], emails: { prepared: {}, screened: [] } };
const STAGED_NOTICES = {
  bells: [{ id: "bell_1" }],
  emails: [{ staged: { id: "mail_1" } }],
};
const mockPrepareNotices = jest.fn(
  async (..._args: unknown[]) => PREPARED_NOTICES,
);
const mockStageNotices = jest.fn(async (..._args: unknown[]) => STAGED_NOTICES);
jest.mock("../../lib/booking/request-notices", () => ({
  prepareNewRequestNotices: (...a: unknown[]) => mockPrepareNotices(...a),
  stageNewRequestNotices: (...a: unknown[]) => mockStageNotices(...a),
}));
const mockFlush = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: (...a: unknown[]) => mockFlush(...a),
}));
jest.mock("../../lib/novu/workflows", () => ({
  ...jest.requireActual("../../lib/novu/workflows"),
  notificationScope: () => ({ organizationId: null, scope: "personal" }),
}));
// The route imports the stale-request sweep for its window constant, and the
// sweep's nudge pass pulls the Novu service and outbox.
jest.mock("../../lib/novu/service", () => ({}));
jest.mock("../../lib/novu/outbox", () => ({ deriveTransactionId: jest.fn() }));
jest.mock("../../lib/novu/resolve-href", () => ({ scopedHref: () => "/x" }));
jest.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { REQUEST: 1 },
  sendNewBookingRequestEmail: jest.fn(async () => ({ success: true })),
}));
jest.mock("../../lib/booking/transitions", () => ({
  appendCreationHistory: jest.fn(async () => undefined),
}));
jest.mock("../../lib/booking/participants", () => ({
  recordParticipants: jest.fn(async () => undefined),
}));
// The expiry sweep the route's module imports ends Stream access; no case here reaches it.
jest.mock("../../lib/stream/access-revocation", () => ({
  revokeEndedSeatAccess: jest.fn(),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

const mockProfile = requestDoorProfile();

interface PublishedRow {
  id: string;
  expertProfileId: string;
  startsAt: Date;
  endsAt: Date;
}
/** The custom rows stored now: the expert saved after the learner picked, so the ids are new. */
const mockPublished: PublishedRow[] = [];
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: jest.requireActual("../fixtures/request-door-db").requestDoorDb(
    () => mockProfile,
    {
      consultation: async () => 0,
      subscription: async () => 0,
      trial: async () => 0,
    },
    {
      expertProfile: {
        findUnique: async () => ({
          bookingMode: mockProfile.bookingMode,
          scheduleType: "CUSTOM",
          deletedAt: null,
        }),
      },
      // The row a request names is gone: the latest save replaced it.
      availabilityWindowWeekly: {
        findFirst: async () => null,
        findMany: async () => [],
      },
      availabilityWindowCustom: {
        findFirst: async () => null,
        findMany: async ({
          where,
        }: {
          where: {
            expertProfileId: string;
            startsAt: { lt: Date };
            endsAt: { gt: Date };
          };
        }) =>
          mockPublished.filter(
            (row) =>
              row.expertProfileId === where.expertProfileId &&
              row.startsAt < where.startsAt.lt &&
              row.endsAt > where.endsAt.gt,
          ),
      },
    },
  ),
}));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { POST } from "../../app/api/scheduling/request-for-approval/route";
import { freezeDateAt } from "../fixtures/frozen-date";

const mockedPrisma = prisma as unknown as {
  consultation: { create: jest.Mock };
};

const request = (body: Record<string, unknown>) =>
  new NextRequest("https://x.test/api/scheduling/request-for-approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      expertProfileId: "cp_1",
      consultationPlanId: "plan_1",
      startsAt: "2030-01-01T10:00:00.000Z",
      endsAt: "2030-01-01T11:00:00.000Z",
      ...body,
    }),
  });

beforeEach(() => {
  jest.clearAllMocks();
  // The 2030 fixtures sit a few weeks ahead, inside the booking horizon.
  freezeDateAt("2029-12-10T00:00:00.000Z");
  jest.spyOn(console, "log").mockImplementation(() => {});
  mockPublished.length = 0;
  // 09:00 to 12:00 on the day, under the id the latest save gave the row.
  mockPublished.push({
    id: "row_after_save",
    expertProfileId: "cp_1",
    startsAt: new Date("2030-01-01T09:00:00.000Z"),
    endsAt: new Date("2030-01-01T12:00:00.000Z"),
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("request door and the availability row id", () => {
  it.each([
    ["custom", { availabilityWindowCustomId: "row_before_save" }],
    ["weekly", { availabilityWindowWeeklyId: "row_before_save" }],
  ])(
    "accepts a still-published time sent with a %s row id that no longer exists",
    async (_kind, ids) => {
      const res = await POST(request(ids));
      expect(res.status).toBe(201);
      expect(mockedPrisma.consultation.create).toHaveBeenCalledTimes(1);
      const { data } = mockedPrisma.consultation.create.mock.calls[0][0];
      expect(data.requestNotes).toContain("row_before_save");
    },
  );

  it("still refuses a time outside the published hours", async () => {
    const res = await POST(
      request({
        startsAt: "2030-01-01T12:00:00.000Z",
        endsAt: "2030-01-01T13:00:00.000Z",
        availabilityWindowCustomId: "row_before_save",
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("OUTSIDE_AVAILABILITY");
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });

  it("still refuses a request that names both a weekly and a custom row", async () => {
    const res = await POST(
      request({
        availabilityWindowWeeklyId: "row_a",
        availabilityWindowCustomId: "row_b",
      }),
    );
    expect(res.status).toBe(400);
    expect(mockedPrisma.consultation.create).not.toHaveBeenCalled();
  });
});
