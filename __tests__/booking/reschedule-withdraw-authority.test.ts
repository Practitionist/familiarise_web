/**
 * @vitest-environment node
 */

/**
 * The initiator withdraws an open reschedule, and only while they still act
 * for the side they opened it from: an expert whose account is STAFF is still
 * the expert, and a learner suspended in the funding org moves nothing. A move
 * an organisation actor opened may also be withdrawn by anyone acting for that
 * same side; a party's own move, and the other side's, stay out of reach.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const caller = vi.hoisted(() => ({
  current: { id: "u-ops", role: "EXPERT", expertProfileId: null } as {
    id: string;
    role: string;
    expertProfileId: string | null;
  },
}));
const open = vi.hoisted(() => ({
  current: {
    id: "rr-1",
    initiatedById: "u-ops",
    initiatorRole: "EXPERT",
    appointment: {
      consultationId: "con-1",
      mentorshipId: null,
      organizationId: "org-1",
      consultation: {
        requestedBy: { userId: "u-buyer" },
        consultationPlan: { expertProfile: { userId: "u-expert" } },
      },
      mentorship: null,
      trial: null,
    },
  },
}));
const hostOrgOperators = vi.hoisted(() => new Set<string>());
const mockSponsorAdmins = vi.hoisted(() => new Set<string>());
const mockSuspended = vi.hoisted(() => vi.fn(async () => false));
// The real helper answers "staff" for a privileged role unless asked as a party.
const mockHostActor = vi.hoisted(() =>
  vi.fn(
    async (
      session: {
        user: { id: string; role: string; expertProfileId: string | null };
      },
      _eventType: string,
      _eventId: string,
      options: { asParty?: boolean } = {},
    ) => {
      const privileged =
        session.user.role === "ADMIN" || session.user.role === "STAFF";
      if (privileged && !options.asParty) return "staff";
      if (session.user.expertProfileId === "cp-1") return "expert";
      return hostOrgOperators.has(session.user.id) ? "host-org" : null;
    },
  ),
);
const mockWithdraw = vi.hoisted(() =>
  vi.fn(
    async (_args?: {
      refusalNow: () => Promise<string | null>;
    }): Promise<{ withdrawn: boolean; refusal?: string | null }> => ({
      withdrawn: true,
    }),
  ),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    rescheduleRequest: { findFirst: vi.fn(async () => open.current) },
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return { session: { user: caller.current } };
  }),
  resolveEventHostActor: (...a: Parameters<typeof mockHostActor>) =>
    mockHostActor(...a),
}));
vi.mock("../../lib/enterprise/suspended-member-sessions", () => ({
  isSuspendedInFundingOrg: (...a: unknown[]) => mockSuspended(...(a as [])),
  membershipSuspendedResponse: () =>
    Response.json({ code: "MEMBERSHIP_SUSPENDED" }, { status: 403 }),
}));
vi.mock("../../lib/booking/org-actor", () => ({
  isOrgAdminOfAppointment: vi.fn(async (userId: string) =>
    mockSponsorAdmins.has(userId),
  ),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  eventMutationLimiter: {},
  rescheduleAppointmentLimiter: {},
}));
// The authority the route asks is the real one; only the withdrawal is stubbed.
vi.mock("../../lib/booking/reschedule-withdraw", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/booking/reschedule-withdraw")
  >("../../lib/booking/reschedule-withdraw")),
  withdrawRescheduleRequest: (...a: unknown[]) => mockWithdraw(...(a as [])),
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/appointments/[appointmentId]/reschedule/withdraw/route";

const withdraw = () =>
  POST(
    new NextRequest(
      "http://localhost/api/appointments/apt-1/reschedule/withdraw",
      {
        method: "POST",
      },
    ),
    { params: Promise.resolve({ appointmentId: "apt-1" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  caller.current = {
    id: "u-ops",
    role: "EXPERT",
    expertProfileId: null,
  };
  open.current = {
    ...open.current,
    initiatedById: "u-ops",
    initiatorRole: "EXPERT",
  };
  hostOrgOperators.clear();
  mockSponsorAdmins.clear();
  mockSuspended.mockResolvedValue(false);
});

it("lets a host-org operator who still holds the role withdraw", async () => {
  hostOrgOperators.add("u-ops");
  expect((await withdraw()).status).toBe(200);
  expect(mockWithdraw).toHaveBeenCalled();
});

it("refuses an initiator who has since left the host org", async () => {
  const res = await withdraw();
  expect(res.status).toBe(403);
  expect((await res.json()).code).toBe("NO_LONGER_A_PARTY");
  expect(mockWithdraw).not.toHaveBeenCalled();
});

it("refuses an initiator who leaves the host org while the withdrawal waits for the lock", async () => {
  hostOrgOperators.add("u-ops");
  // The real withdrawal asks again under its lock and writes only on a null.
  mockWithdraw.mockImplementationOnce(async (args) => {
    hostOrgOperators.clear();
    const refusal = await args!.refusalNow();
    return { withdrawn: refusal === null, refusal };
  });
  const res = await withdraw();
  expect(res.status).toBe(403);
  expect((await res.json()).code).toBe("NO_LONGER_A_PARTY");
});

it("lets the buyer who opened it withdraw", async () => {
  caller.current = {
    id: "u-buyer",
    role: "LEARNER",
    expertProfileId: null,
  };
  open.current = {
    ...open.current,
    initiatedById: "u-buyer",
    initiatorRole: "LEARNER",
  };
  expect((await withdraw()).status).toBe(200);
});

it("answers 404 to anyone but the initiator", async () => {
  caller.current = {
    id: "u-other",
    role: "LEARNER",
    expertProfileId: null,
  };
  expect((await withdraw()).status).toBe(404);
  expect(mockWithdraw).not.toHaveBeenCalled();
});

it.each(["STAFF", "ADMIN"])(
  "lets the expert whose account is %s withdraw their own proposal",
  async (role) => {
    caller.current = { id: "u-ops", role, expertProfileId: "cp-1" };
    expect((await withdraw()).status).toBe(200);
    expect(mockWithdraw).toHaveBeenCalled();
  },
);

it("refuses a non-party STAFF initiator", async () => {
  caller.current = { id: "u-ops", role: "STAFF", expertProfileId: null };
  expect((await withdraw()).status).toBe(403);
  expect(mockWithdraw).not.toHaveBeenCalled();
});

it("refuses a buyer suspended in the organisation funding the booking", async () => {
  caller.current = {
    id: "u-buyer",
    role: "LEARNER",
    expertProfileId: null,
  };
  open.current = {
    ...open.current,
    initiatedById: "u-buyer",
    initiatorRole: "LEARNER",
  };
  mockSuspended.mockResolvedValue(true);
  const res = await withdraw();
  expect(res.status).toBe(403);
  expect((await res.json()).code).toBe("MEMBERSHIP_SUSPENDED");
  expect(mockWithdraw).not.toHaveBeenCalled();
});

describe("a move an organisation actor opened", () => {
  const BUYER = { id: "u-buyer", role: "LEARNER", expertProfileId: null };
  const EXPERT = {
    id: "u-expert",
    role: "EXPERT",
    expertProfileId: "cp-1",
  };
  const sponsorMove = () => {
    mockSponsorAdmins.add("u-sponsor");
    open.current = {
      ...open.current,
      initiatedById: "u-sponsor",
      initiatorRole: "LEARNER",
    };
  };

  it("lets the learner withdraw the sponsor admin's move", async () => {
    sponsorMove();
    caller.current = BUYER;
    const res = await withdraw();
    expect(res.status).toBe(200);
    // Not "your request": the learner did not open it.
    expect((await res.json()).message).toBe(
      "The request to move this booking has been withdrawn, so it keeps its original time.",
    );
    expect(mockWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({
        rescheduleRequestId: "rr-1",
        withdrawnById: "u-buyer",
        sameSideActor: true,
      }),
    );
  });

  it("lets another admin of the sponsor withdraw it", async () => {
    sponsorMove();
    mockSponsorAdmins.add("u-sponsor-2");
    caller.current = { ...BUYER, id: "u-sponsor-2" };
    expect((await withdraw()).status).toBe(200);
  });

  it("lets the plan's expert withdraw a host-org operator's move", async () => {
    hostOrgOperators.add("u-ops");
    caller.current = EXPERT;
    expect((await withdraw()).status).toBe(200);
    expect(mockWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({
        rescheduleRequestId: "rr-1",
        withdrawnById: "u-expert",
        sameSideActor: true,
      }),
    );
  });

  it("leaves a release our staff made to the expert's answer, never a withdraw", async () => {
    open.current = {
      ...open.current,
      initiatedById: "u-staff",
      initiatorRole: "OPERATOR",
    };
    for (const viewer of [EXPERT, BUYER]) {
      caller.current = viewer;
      expect((await withdraw()).status).toBe(404);
    }
    expect(mockWithdraw).not.toHaveBeenCalled();
  });

  it("answers 404 to the other side", async () => {
    sponsorMove();
    caller.current = EXPERT;
    expect((await withdraw()).status).toBe(404);

    open.current = {
      ...open.current,
      initiatedById: "u-ops",
      initiatorRole: "EXPERT",
    };
    caller.current = BUYER;
    expect((await withdraw()).status).toBe(404);
    expect(mockWithdraw).not.toHaveBeenCalled();
  });

  it("refuses a learner suspended in the organisation funding the booking", async () => {
    sponsorMove();
    caller.current = BUYER;
    mockSuspended.mockResolvedValue(true);
    const res = await withdraw();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("MEMBERSHIP_SUSPENDED");
    expect(mockWithdraw).not.toHaveBeenCalled();
  });
});

describe("a party's own move", () => {
  it("is not the sponsor admin's to withdraw", async () => {
    mockSponsorAdmins.add("u-sponsor");
    open.current = {
      ...open.current,
      initiatedById: "u-buyer",
      initiatorRole: "LEARNER",
    };
    caller.current = {
      id: "u-sponsor",
      role: "LEARNER",
      expertProfileId: null,
    };
    expect((await withdraw()).status).toBe(404);
    expect(mockWithdraw).not.toHaveBeenCalled();
  });

  it("is not a host-org operator's to withdraw", async () => {
    hostOrgOperators.add("u-ops");
    open.current = {
      ...open.current,
      initiatedById: "u-expert",
      initiatorRole: "EXPERT",
    };
    expect((await withdraw()).status).toBe(404);
    expect(mockWithdraw).not.toHaveBeenCalled();
  });
});
