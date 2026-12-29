/**
 * @vitest-environment node
 */

/**
 * An unanswered request stops holding its time by the clock while its row is
 * still PENDING, and an approval makes it hold that time again. So approving
 * an unpaid request confirms the time is still free first, as a paid one does.
 */
import { beforeEach, expect, it, vi } from "vitest";
import "../fixtures/held-times-free";
import "../fixtures/booking-patch-edges";
import { NextRequest } from "next/server";

const ID = vi.hoisted(() => "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d");
const START = vi.hoisted(() => new Date(Date.now() + 3 * 24 * 3_600_000));

const mockRevalidate = vi.hoisted(() => vi.fn());
const requestRow = vi.hoisted(() => () => ({
  id: ID,
  status: "PENDING",
  pendingPaymentUrl: null,
  requestedById: "cee-1",
  requestedBy: { id: "cee-1", userId: "u-learner", user: { id: "u-learner" } },
  consultationPlan: {
    pricePaise: 1_000,
    expertProfile: { id: "cp-1", user: { id: "u-expert" } },
  },
  appointment: { id: "appt-1", deletedAt: null, payments: [], occurrences: [] },
}));
const mockTx = vi.hoisted(() => ({
  consultation: {
    findUnique: vi.fn(async () => requestRow()),
    findUniqueOrThrow: vi.fn(async () => requestRow()),
    count: vi.fn(async () => 0),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  appointment: {
    findFirst: vi.fn(async () => null),
    findUnique: vi.fn(async function () {
      return {
        participants: [
          { userId: "u-expert", role: "EXPERT" },
          { userId: "u-learner", role: "LEARNER" },
        ],
        occurrences: [
          {
            startsAt: START,
            endsAt: new Date(START.getTime() + 3_600_000),
            expertProfileId: "cp-1",
          },
        ],
      };
    }),
  },
  appointmentOccurrence: {
    findFirst: vi.fn(async function () {
      return { startsAt: START };
    }),
  },
  bookingStatusHistory: {
    create: vi.fn(async function () {
      return {};
    }),
  },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: {
      findUnique: vi.fn(async () => requestRow()),
      findUniqueOrThrow: vi.fn(async () => requestRow()),
    },
    $transaction: vi.fn(async (run: (tx: unknown) => unknown) => run(mockTx)),
  },
}));
vi.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ScheduleValidationService: vi.fn().mockImplementation(function () {
    return {
      revalidateConflicts: mockRevalidate,
    };
  }),
}));
vi.mock("../../utils/appointmentlock", async () => ({
  ...(await vi.importActual<typeof import("../../utils/appointmentlock")>(
    "../../utils/appointmentlock",
  )),
  lockConsultationApproval: vi.fn(async function () {
    return {};
  }),
  renewApprovalLock: vi.fn(async () => undefined),
  unlockApproval: vi.fn(async () => undefined),
}));
vi.mock("../../lib/booking/approve-request", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/approve-request")>(
    "../../lib/booking/approve-request",
  )),
  mintApprovalPaymentAfterCommit: vi.fn(async function () {
    return {
      status: "not_delivered",
    };
  }),
}));
vi.mock("../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../fixtures/route-auth-mock")>(
      "../fixtures/route-auth-mock",
    )
  ).routeAuthMock(() => ({
    id: "u-expert",
    role: "EXPERT",
    expertProfileId: "cp-1",
    learnerProfileId: null,
  })),
);
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { PATCH } from "../../app/api/bookings/consultations/[consultationId]/route";

const approve = () =>
  PATCH(
    new NextRequest(`http://localhost/api/bookings/consultations/${ID}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "APPROVED" }),
    }),
    { params: Promise.resolve({ consultationId: ID }) } as never,
  );

beforeEach(() => {
  mockRevalidate.mockReset();
  mockTx.consultation.updateMany.mockClear();
});

it("refuses an unpaid approval whose time another booking now holds, and writes nothing", async () => {
  mockRevalidate.mockResolvedValue({
    isValid: false,
    errors: ["Conflicts with another booking"],
    warnings: [],
  });

  const res = await approve();

  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "SCHEDULE_CONFLICT" });
  expect(mockTx.consultation.updateMany).not.toHaveBeenCalled();
});

it("starts the pay window when the time is still free", async () => {
  mockRevalidate.mockResolvedValue({ isValid: true, errors: [], warnings: [] });

  await approve();

  expect(mockRevalidate).toHaveBeenCalledWith(
    [START, new Date(START.getTime() + 1_800_000)],
    "u-expert",
    ["appt-1"],
    "u-learner",
    undefined,
    "cp-1",
  );
  expect(mockTx.consultation.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ status: "APPROVED_PENDING_PAYMENT" }),
    }),
  );
});
