/**
 * @vitest-environment node
 */

// Invariant: allocation is host-side (plan expert, host-org operator, staff);
// on an organisation's plan the named expert hosts only while its active expert;
// only the expert or staff may waive the rules; a sponsor org allocates only
// a booking the expert already APPROVED, and its audit row is written on the
// allocation's transaction.

import { beforeEach, describe, expect, it, vi } from "vitest";
const consultationFindUnique = vi.hoisted(() => vi.fn());
const membershipFindUnique = vi.hoisted(() => vi.fn());
const activeExpertCount = vi.hoisted(() => vi.fn());
const appointmentFindFirst = vi.hoisted(() => vi.fn());
// An audit write outside the allocation's transaction.
const auditOutsideTx = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: {
      findUnique: (...a: unknown[]) => consultationFindUnique(...a),
    },
    orgMembership: {
      findUnique: (...a: unknown[]) => membershipFindUnique(...a),
      count: (...a: unknown[]) => activeExpertCount(...a),
    },
    appointment: { findFirst: (...a: unknown[]) => appointmentFindFirst(...a) },
    orgAuditLog: { create: (...a: unknown[]) => auditOutsideTx(...a) },
  },
}));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
let apiUser: Record<string, unknown> = vi.hoisted(() => ({}));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: apiUser } }),
  requireOrgAccess: async () => ({
    session: { user: { id: "u-payer-owner" } },
    member: { id: "mem-1" },
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  eventMutationLimiter: {},
}));
const expertHasLeftOrg = vi.hoisted(() => vi.fn(async () => false));
vi.mock("../../lib/booking/org-actor", () => ({
  EXPERT_LEFT_ORG_MESSAGE: "left",
  expertHasLeftOrg,
  isActForOrgBooking: () => true,
  isOrgFundedByOrg: async () => true,
}));
vi.mock("../../lib/booking/approve-request", () => ({
  mintApprovalPaymentAfterCommit: vi.fn(),
  approvalMintConflict: () => null,
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn().mockResolvedValue(undefined),
}));
const allocate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/allocation", () => ({
  allocate: (...a: unknown[]) => allocate(...a),
}));
const stageFreed = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      bells: [{ id: "bell_1" }],
      emails: [],
    };
  }),
);
const flushFreed = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
vi.mock("../../lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: (...a: unknown[]) => stageFreed(...a),
  flushBackupInterestNotices: (...a: unknown[]) => flushFreed(...a),
}));

import { NextRequest } from "next/server";
import { resolveEventHostActor } from "@/lib/auth-helpers";
import { handleAllocate } from "@/lib/scheduling/allocate-route";
import { POST as orgAllocate } from "@/app/api/organizations/[orgId]/appointments/[appointmentId]/allocate/route";

type HostSession = Parameters<typeof resolveEventHostActor>[0];
const sessionOf = (user: Partial<HostSession["user"]> = {}): HostSession => ({
  user: {
    id: "u-x",
    role: "LEARNER",
    expertProfileId: undefined,
    ...user,
  } satisfies HostSession["user"],
});

beforeEach(() => {
  vi.clearAllMocks();
  consultationFindUnique.mockResolvedValue({
    consultationPlan: {
      expertProfileId: "cp-host",
      organizationId: "org-host",
    },
  });
  membershipFindUnique.mockResolvedValue(null);
  // The named expert is an active expert of `org-host` unless a case says otherwise.
  activeExpertCount.mockResolvedValue(1);
  allocate.mockResolvedValue({ success: true, appointments: [] });
});

const hostOrgOperator = () =>
  membershipFindUnique.mockResolvedValue({
    status: "ACTIVE",
    role: "OWNER",
    organization: { status: "ACTIVE" },
  });

describe("resolveEventHostActor", () => {
  const actor = (user: Partial<HostSession["user"]>) =>
    resolveEventHostActor(sessionOf(user), "consultation", "c1");

  it("refuses the learner", async () => {
    expect(await actor({})).toBeNull();
  });

  const NAMED_EXPERT = { role: "EXPERT", expertProfileId: "cp-host" };

  it("admits the plan's own expert while an active expert of the organisation that owns the plan", async () => {
    expect(await actor(NAMED_EXPERT)).toBe("expert");
    expect(activeExpertCount).toHaveBeenCalledWith({
      where: {
        organizationId: "org-host",
        expertProfileId: "cp-host",
        status: "ACTIVE",
        persona: "EXPERT",
      },
    });
  });

  it("refuses the plan's own expert once no longer an active expert of that organisation", async () => {
    activeExpertCount.mockResolvedValue(0);
    expect(await actor(NAMED_EXPERT)).toBeNull();
  });

  it("admits an independent expert on their own plan with no membership read", async () => {
    consultationFindUnique.mockResolvedValue({
      consultationPlan: { expertProfileId: "cp-host", organizationId: null },
    });
    expect(await actor(NAMED_EXPERT)).toBe("expert");
    expect(activeExpertCount).not.toHaveBeenCalled();
    expect(membershipFindUnique).not.toHaveBeenCalled();
  });

  it("refuses an expert who is this booking's learner", async () => {
    expect(
      await actor({ role: "EXPERT", expertProfileId: "cp-other" }),
    ).toBeNull();
  });

  it("admits an operator of the plan's host org", async () => {
    hostOrgOperator();
    expect(await actor({})).toBe("host-org");
  });
});

describe("a former expert of the organisation that owns the plan", () => {
  const allocateWith = (body: Record<string, unknown>) => {
    apiUser = { id: "u-cp", role: "EXPERT", expertProfileId: "cp-host" };
    activeExpertCount.mockResolvedValue(0);
    return handleAllocate(
      new NextRequest("http://localhost/x", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
      "consultation",
      "0193b2c4-fe9e-747c-8bf2-c90a177ef274",
    );
  };

  it.each([
    ["picked times", { isAuto: false, slots: ["2026-12-01T10:00:00.000Z"] }],
    ["automatic times", { isAuto: true }],
    ["approving the requested times", { useRequestedSlots: true }],
    ["scheduling the remaining sessions", { isAuto: true, topUp: true }],
  ])("is refused %s, as on a webinar or class", async (_mode, body) => {
    const res = await allocateWith(body);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "You are not authorized to access this event",
    });
    expect(allocate).not.toHaveBeenCalled();
  });

  it("still allocates as a host-organisation operator, inside the rules", async () => {
    hostOrgOperator();
    const res = await allocateWith({ isAuto: true, override: true });

    expect(res.status).toBe(200);
    expect(allocate.mock.calls[0][0].override).toBe(false);
  });
});

describe("allocate rule-waiving flags", () => {
  const patch = () =>
    handleAllocate(
      new NextRequest("http://localhost/x", {
        method: "PATCH",
        body: JSON.stringify({
          isAuto: false,
          useRequestedSlots: true,
          override: true,
          allowPartial: true,
          topUp: true,
        }),
      }),
      "consultation",
      "0193b2c4-fe9e-747c-8bf2-c90a177ef274",
    );
  const flags = () => {
    const [request] = allocate.mock.calls[0];
    return {
      override: request.override,
      allowPartial: request.allowPartial,
      topUp: request.topUp,
    };
  };

  it("ignores them for a host-org operator", async () => {
    apiUser = { id: "u-op", role: "LEARNER" };
    hostOrgOperator();
    expect((await patch()).status).toBe(200);
    expect(flags()).toEqual({
      override: false,
      allowPartial: false,
      topUp: false,
    });
  });

  it("records the actor, and an org audit row for a host-org operator", async () => {
    apiUser = { id: "u-op", role: "LEARNER" };
    membershipFindUnique.mockResolvedValue({
      id: "mem-op",
      status: "ACTIVE",
      role: "OWNER",
      organization: { status: "ACTIVE" },
    });
    await patch();
    const [request] = allocate.mock.calls[0];
    expect(request.actorUserId).toBe("u-op");
    const orgAuditLog = { create: vi.fn() };
    await request.inTx(
      { orgAuditLog },
      { expertProfileId: "cp-host", freedWindows: [], placed: [] },
    );
    expect(orgAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: "org-host",
        actorOrgMembershipId: "mem-op",
        action: "APPOINTMENT_ALLOCATED_FOR_ORG",
      }),
    });
  });

  it("honours them for the plan's own expert", async () => {
    apiUser = {
      id: "u-cp",
      role: "EXPERT",
      expertProfileId: "cp-host",
    };
    expect((await patch()).status).toBe(200);
    expect(flags()).toEqual({
      override: true,
      allowPartial: true,
      topUp: true,
    });
  });
});

describe("the zone a refusal names a time in", () => {
  it.each([
    ["the page's own, labelled", "Europe/Berlin", "Europe/Berlin", false],
    [
      "the saved one when the page shows it",
      "Asia/Kolkata",
      "Asia/Kolkata",
      true,
    ],
    ["the saved one when the page names none", undefined, "Asia/Kolkata", true],
    [
      "the saved one when the name is unknown",
      "Mars/Base",
      "Asia/Kolkata",
      true,
    ],
  ])("is %s", async (_case, displayZone, zone, own) => {
    apiUser = {
      id: "u-cp",
      role: "EXPERT",
      expertProfileId: "cp-host",
      timezone: "Asia/Kolkata",
    };
    const res = await handleAllocate(
      new NextRequest("http://localhost/x", {
        method: "PATCH",
        body: JSON.stringify({ isAuto: true, displayZone }),
      }),
      "consultation",
      "0193b2c4-fe9e-747c-8bf2-c90a177ef274",
    );
    expect(res.status).toBe(200);
    expect(allocate.mock.calls[0][0].viewer).toEqual({ zone, own });
  });
});

const APPROVED_BOOKING = {
  id: "appt-1",
  organizationId: "org-payer",
  consultationId: "c1",
  mentorshipId: null,
  consultation: {
    status: "APPROVED",
    consultationPlan: { expertProfileId: "cp-host" },
  },
  mentorship: null,
};
const SPONSOR_PARAMS = {
  params: Promise.resolve({ orgId: "org-payer", appointmentId: "appt-1" }),
};
const sponsorRequest = (body: Record<string, unknown>) =>
  new NextRequest("http://localhost/x", {
    method: "POST",
    body: JSON.stringify(body),
  });

describe("sponsor-org allocate", () => {
  const post = (status: string) => {
    appointmentFindFirst.mockResolvedValue({
      ...APPROVED_BOOKING,
      consultation: { ...APPROVED_BOOKING.consultation, status },
    });
    return orgAllocate(
      sponsorRequest({ isAuto: true, overrideReason: "ops request" }),
      SPONSOR_PARAMS,
    );
  };

  it("answers 409 EXPERT_APPROVAL_REQUIRED on a PENDING booking", async () => {
    const res = await post("PENDING");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "EXPERT_APPROVAL_REQUIRED",
    });
    expect(allocate).not.toHaveBeenCalled();
  });

  it("sets no time once the expert has left the organisation that paid", async () => {
    expertHasLeftOrg.mockResolvedValueOnce(true);
    const res = await post("APPROVED");
    expect(expertHasLeftOrg).toHaveBeenCalledWith("org-payer", "cp-host");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "EXPERT_LEFT_ORGANISATION",
    });
    expect(allocate).not.toHaveBeenCalled();
  });

  it("refuses a picked time off the half-hour grid, as every other allocate door does", async () => {
    const res = await orgAllocate(
      sponsorRequest({
        isAuto: false,
        slots: ["2026-12-01T10:15:00.000Z"],
        overrideReason: "ops request",
      }),
      SPONSOR_PARAMS,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "Times start on the hour or half hour",
    });
    expect(allocate).not.toHaveBeenCalled();
  });

  it("allocates an APPROVED booking with the CAS narrowed to APPROVED", async () => {
    const res = await post("APPROVED");
    expect(res.status).toBe(200);
    expect(allocate).toHaveBeenCalledWith(
      expect.objectContaining({
        approvableFrom: ["APPROVED"],
        initialAllocation: true,
        actorUserId: "u-payer-owner",
      }),
    );
  });

  describe("the organisation's audit row", () => {
    type InTx = (tx: unknown, moved: unknown) => Promise<void>;
    const MOVED = { expertProfileId: "cp-host", freedWindows: [], placed: [] };
    const txAudit = vi.fn();
    const tx = { orgAuditLog: { create: (...a: unknown[]) => txAudit(...a) } };
    beforeEach(() => {
      txAudit.mockResolvedValue({});
    });
    /** The allocator as it commits: the hook runs on its transaction, and a throw fails the allocation. */
    const committing = async (req: { inTx?: InTx }) => {
      try {
        await req.inTx?.(tx, MOVED);
      } catch {
        return { success: false, errorCode: "UNKNOWN_ERROR", httpStatus: 500 };
      }
      return { success: true, appointments: [] };
    };

    it.each([
      ["automatic times", { isAuto: true }, "auto", null],
      [
        "picked times",
        { isAuto: false, slots: ["2026-12-01T10:00:00.000Z"] },
        "manual",
        ["2026-12-01T10:00:00.000Z"],
      ],
    ])(
      "is written on the allocation's transaction for %s",
      async (_label, picks, mode, slots) => {
        allocate.mockImplementation(committing);
        appointmentFindFirst.mockResolvedValue(APPROVED_BOOKING);

        const res = await orgAllocate(
          sponsorRequest({ ...picks, overrideReason: "ops request" }),
          SPONSOR_PARAMS,
        );

        expect(res.status).toBe(200);
        expect(txAudit).toHaveBeenCalledTimes(1);
        expect(txAudit).toHaveBeenCalledWith({
          data: {
            organizationId: "org-payer",
            actorOrgMembershipId: "mem-1",
            category: "MEMBER",
            action: "APPOINTMENT_ALLOCATED_FOR_ORG",
            description:
              "Allocated calendar slots for a booking on behalf of the organization",
            details: {
              appointmentId: "appt-1",
              eventType: "consultation",
              eventId: "c1",
              mode,
              slots,
              overrideReason: "ops request",
            },
          },
        });
        expect(auditOutsideTx).not.toHaveBeenCalled();
      },
    );

    it("fails the allocation when it cannot be written, instead of answering 200 without it", async () => {
      allocate.mockImplementation(committing);
      txAudit.mockRejectedValue(new Error("audit insert failed"));

      const res = await post("APPROVED");

      expect(res.status).toBe(500);
      expect(auditOutsideTx).not.toHaveBeenCalled();
    });

    it("is not written again when the allocator replays an idempotent request without opening a transaction", async () => {
      allocate.mockResolvedValue({ success: true, appointments: [] });

      const res = await post("APPROVED");

      expect(res.status).toBe(200);
      expect(txAudit).not.toHaveBeenCalled();
      expect(auditOutsideTx).not.toHaveBeenCalled();
    });

    it("is not written when the allocation is refused", async () => {
      allocate.mockResolvedValue({
        success: false,
        errorCode: "ALREADY_ALLOCATED",
        httpStatus: 409,
      });

      expect((await post("APPROVED")).status).toBe(409);
      expect(txAudit).not.toHaveBeenCalled();
      expect(auditOutsideTx).not.toHaveBeenCalled();
    });
  });
});

describe("a booking re-placed through the allocate route", () => {
  const FREED = {
    startsAt: new Date("2026-12-01T10:00:00.000Z"),
    endsAt: new Date("2026-12-01T11:00:00.000Z"),
  };
  const PLACED = {
    startsAt: new Date("2026-12-03T10:00:00.000Z"),
    endsAt: new Date("2026-12-03T11:00:00.000Z"),
  };

  it("tells the learners waiting on the time it freed, in the allocation's transaction, and sends after the commit", async () => {
    apiUser = {
      id: "u-cp",
      role: "EXPERT",
      expertProfileId: "cp-host",
    };
    const tx = { marker: "allocation-tx" };
    allocate.mockImplementation(
      async (req: {
        inTx?: (tx: unknown, moved: unknown) => Promise<void>;
      }) => {
        await req.inTx?.(tx, {
          expertProfileId: "cp-host",
          freedWindows: [FREED],
          placed: [PLACED],
        });
        return { success: true, appointments: [] };
      },
    );

    const res = await handleAllocate(
      new NextRequest("http://localhost/x", {
        method: "PATCH",
        body: JSON.stringify({ isAuto: false, slots: [PLACED.startsAt] }),
      }),
      "consultation",
      "0193b2c4-fe9e-747c-8bf2-c90a177ef274",
    );

    expect(res.status).toBe(200);
    expect(stageFreed).toHaveBeenCalledWith(tx, "cp-host", [FREED], [PLACED]);
    expect(flushFreed).toHaveBeenCalledWith({
      bells: [{ id: "bell_1" }],
      emails: [],
    });
  });
});

describe("an allocation refusal carries what the client acts on", () => {
  const TAKEN = "2026-12-01T10:00:00.000Z";
  const viaExpert = () => {
    apiUser = {
      id: "u-cp",
      role: "EXPERT",
      expertProfileId: "cp-host",
    };
    return handleAllocate(
      new NextRequest("http://localhost/x", {
        method: "PATCH",
        body: JSON.stringify({ isAuto: false, slots: [TAKEN] }),
      }),
      "consultation",
      "0193b2c4-fe9e-747c-8bf2-c90a177ef274",
    );
  };
  const viaSponsorOrg = () => {
    appointmentFindFirst.mockResolvedValue(APPROVED_BOOKING);
    return orgAllocate(
      sponsorRequest({ isAuto: true, overrideReason: "ops request" }),
      SPONSOR_PARAMS,
    );
  };

  it.each([
    ["the expert's route", viaExpert],
    ["the sponsor organisation's route", viaSponsorOrg],
  ])("%s names the taken times", async (_, call) => {
    allocate.mockResolvedValue({
      success: false,
      error: "One of these times was just taken.",
      errorCode: "TIMES_TAKEN",
      httpStatus: 409,
      takenSlotStarts: [TAKEN],
    });
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).takenSlotStarts).toEqual([TAKEN]);
    expect(res.headers.get("Retry-After")).toBeNull();
  });

  it.each([
    ["the expert's route", viaExpert],
    ["the sponsor organisation's route", viaSponsorOrg],
  ])("%s says when to retry a lost race", async (_, call) => {
    allocate.mockResolvedValue({
      success: false,
      error: "Someone else is booking right now.",
      errorCode: "ALLOCATION_RACE",
      httpStatus: 409,
      retryAfterSeconds: 5,
    });
    const res = await call();
    expect((await res.json()).retryAfterSeconds).toBe(5);
    expect(res.headers.get("Retry-After")).toBe("5");
  });
});
