/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../booking-algorithm/setup.vt";

const mockFindFirst = vi.hoisted(() => vi.fn());
const mockHostActor = vi.hoisted(() => vi.fn());
const mockOrgAdmin = vi.hoisted(() => vi.fn());
const mockDecline = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({
  current: { id: "u", role: "CONSULTANT" } as Record<string, unknown>,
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
  acceptProposal: vi.fn(),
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
    consultation: { requestedBy: { userId: "consultee-user" } },
    mentorship: null,
  },
});

const decline = () =>
  POST(
    new NextRequest(
      "http://localhost/api/appointments/appt-1/reschedule/respond",
      {
        method: "POST",
        body: JSON.stringify({ action: "decline" }),
        headers: { "Content-Type": "application/json" },
      },
    ),
    { params: Promise.resolve({ appointmentId: "appt-1" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockDecline.mockResolvedValue({ done: true, restoredFully: true });
  mockOrgAdmin.mockResolvedValue(false);
  mockHostActor.mockResolvedValue(null);
});

describe("reschedule answers on org-hosted plans", () => {
  it("a host-org operator answers a consultee's proposal", async () => {
    mockFindFirst.mockResolvedValue(open("LEARNER", "consultee-user"));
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
    expect(mockDecline).toHaveBeenCalledWith({
      rescheduleRequestId: "req-1",
      resolvedById: "operator-user",
    });
  });

  it("the consultee answers a proposal a host-org operator made", async () => {
    mockFindFirst.mockResolvedValue(open("EXPERT", "operator-user"));
    session.current = { id: "consultee-user", role: "LEARNER" };
    expect((await decline()).status).toBe(200);
  });

  it("the paying org's admin answers a consultant-side proposal", async () => {
    mockFindFirst.mockResolvedValue(open("EXPERT", "expert-user"));
    mockOrgAdmin.mockResolvedValue(true);
    session.current = { id: "payer-admin", role: "LEARNER" };
    expect((await decline()).status).toBe(200);
  });

  it("nobody answers their own proposal, and staff never answer here", async () => {
    mockFindFirst.mockResolvedValue(open("LEARNER", "consultee-user"));
    session.current = { id: "consultee-user", role: "LEARNER" };
    expect((await decline()).status).toBe(404);

    mockHostActor.mockResolvedValue("staff");
    session.current = { id: "staff-user", role: "STAFF" };
    expect((await decline()).status).toBe(404);
    expect(mockDecline).not.toHaveBeenCalled();
  });

  it("a consultee cannot answer a consultee-side proposal on someone's behalf", async () => {
    mockFindFirst.mockResolvedValue(open("LEARNER", "payer-admin"));
    session.current = { id: "consultee-user", role: "LEARNER" };
    expect((await decline()).status).toBe(404);
  });
});
