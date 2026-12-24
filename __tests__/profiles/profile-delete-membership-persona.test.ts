/**
 * @vitest-environment node
 */

/**
 * A profile that a membership holds as its persona is not hard-deleted: the
 * membership's profile link is Restrict, so both owner delete routes answer
 * 409 PROFILE_IN_MEMBERSHIP before any write.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockMembershipCount = vi.hoisted(() => vi.fn());
const mockExpertDelete = vi.hoisted(() => vi.fn());
const mockLearnerDelete = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: {
      findUnique: vi.fn(async function () {
        return {
          userId: "u-1",
          deletedAt: null,
          _count: {
            earnings: 0,
            organizationEarnings: 0,
            payouts: 0,
            tdsRecords: 0,
          },
        };
      }),
      delete: (...a: unknown[]) => mockExpertDelete(...a),
    },
    learnerProfile: {
      findUnique: vi.fn(async function () {
        return { userId: "u-1" };
      }),
      delete: (...a: unknown[]) => mockLearnerDelete(...a),
    },
    orgMembership: { count: (...a: unknown[]) => mockMembershipCount(...a) },
    consultation: { count: vi.fn(async () => 0) },
    mentorship: { count: vi.fn(async () => 0) },
    webinar: { count: vi.fn(async () => 0) },
    class: { count: vi.fn(async () => 0) },
    payment: { count: vi.fn(async () => 0) },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "u-1", role: "USER" } }),
}));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({
    session: { user: { id: "u-1", role: "USER" } },
  }),
}));
vi.mock("../../lib/booking/active-appointments", () => ({
  checkActiveAppointments: async () => ({ hasActive: false, details: [] }),
}));
vi.mock("../../app/api/user/consultants/utils/consultee-bookings", () => ({
  checkConsulteeActiveBookings: async () => ({
    hasActive: false,
    details: [],
  }),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { DELETE as deleteExpert } from "@/app/api/user/consultants/[id]/route";
import { DELETE as deleteLearner } from "@/app/api/user/consultees/[id]/route";

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const call = (path: string) =>
  new NextRequest(`http://localhost${path}`, { method: "DELETE" });

beforeEach(() => vi.clearAllMocks());

it.each([
  [
    "expert",
    () => deleteExpert(call("/api/user/consultants/ep-1"), params("ep-1")),
  ],
  [
    "learner",
    () => deleteLearner(call("/api/user/consultees/lp-1"), params("lp-1")),
  ],
])(
  "refuses to hard-delete an %s profile a membership holds as its persona",
  async (_kind, run) => {
    mockMembershipCount.mockResolvedValue(1);
    const res = await run();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "PROFILE_IN_MEMBERSHIP" });
    expect(mockExpertDelete).not.toHaveBeenCalled();
    expect(mockLearnerDelete).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  },
);

it("still deletes a learner profile no membership holds", async () => {
  mockMembershipCount.mockResolvedValue(0);
  mockLearnerDelete.mockResolvedValue({ id: "lp-1" });
  const res = await deleteLearner(
    call("/api/user/consultees/lp-1"),
    params("lp-1"),
  );
  expect(res.status).toBe(200);
  expect(mockLearnerDelete).toHaveBeenCalledWith({ where: { id: "lp-1" } });
});

// What Prisma 7 + adapter-pg throw when a Restrict key refuses a delete.
const keyRefusal = (constraint: string) =>
  new Prisma.PrismaClientKnownRequestError("Foreign key constraint violated", {
    code: "P2003",
    clientVersion: "test",
    meta: {
      driverAdapterError: { cause: { constraint: { index: constraint } } },
    },
  });

describe.each([
  [
    "expert",
    () => deleteExpert(call("/api/user/consultants/ep-1"), params("ep-1")),
    (error: unknown) => mockTransaction.mockRejectedValue(error),
  ],
  [
    "learner",
    () => deleteLearner(call("/api/user/consultees/lp-1"), params("lp-1")),
    (error: unknown) => mockLearnerDelete.mockRejectedValue(error),
  ],
])("a delete refused by a key after the counts, %s", (_kind, run, refuse) => {
  beforeEach(() => mockMembershipCount.mockResolvedValue(0));

  it("answers PROFILE_IN_MEMBERSHIP when a membership key refused it", async () => {
    refuse(keyRefusal("OrgMembership_learnerProfileId_fkey"));
    const res = await run();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "PROFILE_IN_MEMBERSHIP" });
  });

  it("answers BOOKING_HISTORY_BLOCKS_DELETE when a booking key refused it", async () => {
    refuse(keyRefusal("Consultation_requestedById_fkey"));
    const res = await run();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "BOOKING_HISTORY_BLOCKS_DELETE",
    });
  });
});
