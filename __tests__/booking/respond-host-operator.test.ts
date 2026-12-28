/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../booking-algorithm/setup";

const mockFindFirst = vi.hoisted(() => vi.fn());
const mockHostActor = vi.hoisted(() => vi.fn());
const mockOrgAdmin = vi.hoisted(() => vi.fn());
const mockDecline = vi.hoisted(() => vi.fn());
const mockAccept = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({
  current: { id: "u", role: "EXPERT" } as Record<string, unknown>,
}));

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    rescheduleRequest: { findFirst: (...a: unknown[]) => mockFindFirst(...a) },
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: session.current } }),
  resolveEventHostActor: (...a: unknown[]) => mockHostActor(...a),
}));
vi.mock("@/lib/booking/org-actor", () => ({
  isOrgAdminOfAppointment: (...a: unknown[]) => mockOrgAdmin(...a),
}));
vi.mock("@/lib/booking/reschedule-respond", () => ({
  declineProposal: (...a: unknown[]) => mockDecline(...a),
  acceptProposal: (...a: unknown[]) => mockAccept(...a),
}));
vi.mock("@/lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  eventMutationLimiter: {},
  rescheduleAppointmentLimiter: {},
}));
vi.mock("@/lib/enterprise/suspended-member-sessions", () => ({
  isSuspendedInFundingOrg: vi.fn(async () => false),
  membershipSuspendedResponse: vi.fn(),
}));
vi.mock("@/lib/payments/dispute-guard", () => ({
  hasActiveDisputeForAppointment: vi.fn(async () => false),
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/appointments/[appointmentId]/reschedule/respond/route";

const open = (initiatorRole: "LEARNER" | "EXPERT", initiatedById: string) => ({
  id: "req-1",
  initiatedById,
  initiatorRole,
  appointment: {
    consultationId: "cons-1",
    mentorshipId: null,
    organizationId: null,
    consultation: { requestedBy: { userId: "learner-user" } },
    mentorship: null,
  },
});

const answer = (action: "accept" | "decline") =>
  POST(
    new NextRequest(
      "http://localhost/api/appointments/appt-1/reschedule/respond",
      {
        method: "POST",
        body: JSON.stringify({ action }),
        headers: { "Content-Type": "application/json" },
      },
    ),
    { params: Promise.resolve({ appointmentId: "appt-1" }) },
  );
const decline = () => answer("decline");

beforeEach(() => {
  vi.clearAllMocks();
  mockDecline.mockResolvedValue({ done: true, restoredFully: true });
  mockOrgAdmin.mockResolvedValue(false);
  mockHostActor.mockResolvedValue(null);
});

describe("reschedule answers on org-hosted plans", () => {
  it("a host-org operator answers a learner's proposal", async () => {
    mockFindFirst.mockResolvedValue(open("LEARNER", "learner-user"));
    mockHostActor.mockResolvedValue("host-org");
    session.current = { id: "operator-user", role: "LEARNER" };
    const res = await decline();
    expect(res.status).toBe(200);
    expect(mockHostActor).toHaveBeenCalledWith(
      expect.objectContaining({ user: session.current }),
      "consultation",
      "cons-1",
      { asParty: true },
    );
    expect(mockDecline).toHaveBeenCalledWith(
      expect.objectContaining({
        rescheduleRequestId: "req-1",
        resolvedById: "operator-user",
      }),
    );
  });

  it.each(["accept", "decline"] as const)(
    "an operator who loses the role while the %s waits for the lock changes nothing",
    async (action) => {
      mockFindFirst.mockResolvedValue(open("LEARNER", "learner-user"));
      mockHostActor
        .mockResolvedValueOnce("host-org")
        .mockResolvedValueOnce(null);
      // The real decline asks under its lock and writes only on a yes.
      mockDecline.mockImplementation(
        async (args: { mayStillAnswer: () => Promise<boolean> }) =>
          (await args.mayStillAnswer())
            ? { done: true, restoredFully: true }
            : { done: false, reason: "ROLE_LOST" },
      );
      mockAccept.mockResolvedValue({ done: true });
      session.current = { id: "operator-user", role: "LEARNER" };

      expect((await answer(action)).status).toBe(404);
      expect(mockAccept).not.toHaveBeenCalled();
    },
  );

  it("the learner answers a proposal a host-org operator made", async () => {
    mockFindFirst.mockResolvedValue(open("EXPERT", "operator-user"));
    session.current = { id: "learner-user", role: "LEARNER" };
    expect((await decline()).status).toBe(200);
  });

  it("the paying org's admin answers an expert-side proposal", async () => {
    mockFindFirst.mockResolvedValue(open("EXPERT", "expert-user"));
    mockOrgAdmin.mockResolvedValue(true);
    session.current = { id: "payer-admin", role: "LEARNER" };
    expect((await decline()).status).toBe(200);
  });

  it("nobody answers their own proposal, and staff never answer here", async () => {
    mockFindFirst.mockResolvedValue(open("LEARNER", "learner-user"));
    session.current = { id: "learner-user", role: "LEARNER" };
    expect((await decline()).status).toBe(404);

    mockHostActor.mockResolvedValue("staff");
    session.current = { id: "staff-user", role: "STAFF" };
    expect((await decline()).status).toBe(404);
    expect(mockDecline).not.toHaveBeenCalled();
  });

  it("a learner cannot answer a learner-side proposal on someone's behalf", async () => {
    mockFindFirst.mockResolvedValue(open("LEARNER", "payer-admin"));
    session.current = { id: "learner-user", role: "LEARNER" };
    expect((await decline()).status).toBe(404);
  });
});
