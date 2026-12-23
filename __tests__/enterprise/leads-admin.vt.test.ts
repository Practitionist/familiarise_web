/**
 * @vitest-environment node
 */

/**
 * Leads on the permission matrix (`leads.manage`, ADMIN only): the list and
 * the transition door. The list pages newest first, searches organisation,
 * contact name and email, and counts each status under that search. A
 * transition is CAS on the prior status read in the transaction, writes one
 * `lead.transition` audit row, and a miss is 409. Only a move to lost must
 * give a reason; any reason that is sent must still be a real one.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));

const mockViewer: { role: "ADMIN" | "STAFF" | "USER" } = vi.hoisted(() => ({
  role: "ADMIN",
}));
const mockGate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async (surface: BackofficeSurface) => {
    mockGate(surface);
    return (
      await vi.importActual<
        typeof import("../../lib/auth/backoffice-permissions")
      >("../../lib/auth/backoffice-permissions")
    ).hasBackofficePermission(mockViewer.role, surface)
      ? { session: { user: { id: "op-1", role: mockViewer.role } } }
      : {
          error: (
            await vi.importActual<typeof import("next/server")>("next/server")
          ).NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
        };
  },
}));

const mockLimit = vi.hoisted(() => vi.fn());
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: (...args: unknown[]) => mockLimit(...args),
  adminMutationLimiter: { limit: vi.fn() },
}));

const mockLead = vi.hoisted(() => ({
  findMany: vi.fn(),
  groupBy: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  findUniqueOrThrow: vi.fn(),
}));
const mockOpsLog = vi.hoisted(() => ({
  create: vi.fn(async function () {
    return { id: "ops-row" };
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    get lead() {
      return mockLead;
    },
    get opsActionLog() {
      return mockOpsLog;
    },
    $transaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({ lead: mockLead, opsActionLog: mockOpsLog }),
  },
}));

import { GET } from "../../app/api/admin/leads/route";
import { NO_REASON_GIVEN } from "../../lib/backoffice/ops-action-log";
import { leadPageSchema } from "../../lib/backoffice/people-list-schemas";
import { PATCH } from "../../app/api/admin/leads/[leadId]/route";

function drive(body: Record<string, unknown>) {
  const req = new NextRequest(
    "http://localhost/api/admin/leads/0193a8b2-0000-7000-8000-0000000000e1",
    {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    },
  );
  return PATCH(req, {
    params: Promise.resolve({ leadId: "0193a8b2-0000-7000-8000-0000000000e1" }),
  });
}
const reason = "Called the buyer back";

beforeEach(() => {
  vi.clearAllMocks();
  mockViewer.role = "ADMIN";
  mockLimit.mockResolvedValue(null);
  mockLead.findMany.mockResolvedValue([]);
  mockLead.groupBy.mockResolvedValue([]);
  mockLead.findUnique.mockResolvedValue({ status: "NEW" });
  mockLead.updateMany.mockResolvedValue({ count: 1 });
  mockLead.findUniqueOrThrow.mockResolvedValue({
    id: "0193a8b2-0000-7000-8000-0000000000e1",
    status: "CONTACTED",
  });
});

describe("leads routes on leads.manage", () => {
  it.each([
    ["ADMIN", 200],
    ["STAFF", 403],
    ["USER", 403],
  ] as const)("GET as %s answers %i", async (role, status) => {
    mockViewer.role = role;
    const res = await GET(new NextRequest("http://localhost/api/admin/leads"));
    expect(res.status).toBe(status);
    expect(mockGate).toHaveBeenCalledWith("leads.manage");
  });

  it("GET refuses an unknown status filter", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/admin/leads?status=toString"),
    );
    expect(res.status).toBe(400);
    expect(mockLead.findMany).not.toHaveBeenCalled();
    expect(mockLead.groupBy).not.toHaveBeenCalled();
  });
});

describe("GET /api/admin/leads", () => {
  const list = (query = "") =>
    GET(new NextRequest(`http://localhost/api/admin/leads${query}`));
  const contains = (value: string) => ({
    contains: value,
    mode: "insensitive",
  });
  const AT = new Date("2026-04-01T00:00:00.000Z");
  const row = {
    id: "0193a8b2-0000-7000-8000-0000000000e1",
    sourceCategory: "ENTERPRISE",
    companyName: "Acme",
    contactName: "Asha Rao",
    contactEmail: "buyer@example.test",
    phone: null,
    subject: "Team plan",
    message: "Hello",
    status: "CONTACTED",
    createdAt: AT,
  };
  const groups = [
    { status: "NEW", _count: { _all: 4 } },
    { status: "CONTACTED", _count: { _all: 3 } },
    { status: "CLOSED_LOST", _count: { _all: 2 } },
  ];

  it("counts every status, a status with no lead as zero, and totals the one asked for", async () => {
    mockLead.findMany.mockResolvedValue([row]);
    mockLead.groupBy.mockResolvedValue(groups);
    const res = await list("?status=CONTACTED");
    const body = leadPageSchema.parse(await res.json());
    expect(body.counts).toEqual({
      NEW: 4,
      CONTACTED: 3,
      QUALIFIED: 0,
      CLOSED_WON: 0,
      CLOSED_LOST: 2,
    });
    expect(body.pagination).toEqual({
      page: 1,
      limit: 25,
      total: 3,
      totalPages: 1,
    });
    expect(body.leads).toHaveLength(1);
    expect(mockLead.groupBy).toHaveBeenCalledWith({
      by: ["status"],
      where: {},
      _count: { _all: true },
    });
  });

  it("totals every lead when no status is asked for", async () => {
    mockLead.groupBy.mockResolvedValue(groups);
    const body = leadPageSchema.parse(await (await list()).json());
    expect(body.pagination.total).toBe(9);
    expect(mockLead.findMany.mock.calls[0][0].where).toEqual({});
  });

  it("searches the organisation, the contact's name and their email, and counts under the same search", async () => {
    await list("?status=NEW&search=%20acme%20");
    const search = {
      OR: [
        { companyName: contains("acme") },
        { contactName: contains("acme") },
        { contactEmail: contains("acme") },
      ],
    };
    expect(mockLead.findMany.mock.calls[0][0].where).toEqual({
      ...search,
      status: "NEW",
    });
    // The counts span every status, so they leave the status out.
    expect(mockLead.groupBy.mock.calls[0][0].where).toEqual(search);
  });

  it("pages newest first with an id tie-break, at most 100 rows", async () => {
    await list("?page=3&limit=10");
    expect(mockLead.findMany.mock.calls[0][0]).toMatchObject({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: 20,
      take: 10,
    });
    await list("?page=abc&limit=999");
    expect(mockLead.findMany.mock.calls[1][0]).toMatchObject({
      skip: 0,
      take: 100,
    });
  });
});

describe("the transition door on leads.manage", () => {
  it.each([
    ["ADMIN", 200],
    ["STAFF", 403],
    ["USER", 403],
  ] as const)("PATCH as %s answers %i", async (role, status) => {
    mockViewer.role = role;
    const res = await drive({ from: "NEW", status: "CONTACTED", reason });
    expect(res.status).toBe(status);
    expect(mockGate).toHaveBeenCalledWith("leads.manage");
    expect(mockLead.updateMany).toHaveBeenCalledTimes(status === 403 ? 0 : 1);
  });
});

describe("PATCH /api/admin/leads/[leadId]", () => {
  const REFUSED = {
    error: "Give a reason of at least 5 characters.",
    code: "INVALID_BODY",
  };
  const expectLoggedReason = (value: string) =>
    expect(mockOpsLog.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ reason: value }),
      }),
    );

  describe("the reason", () => {
    it("is required to mark a lead lost: without one nothing moves and nothing is logged", async () => {
      const res = await drive({ from: "NEW", status: "CLOSED_LOST" });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(REFUSED);
      expect(mockLead.findUnique).not.toHaveBeenCalled();
      expect(mockLead.updateMany).not.toHaveBeenCalled();
      expect(mockOpsLog.create).not.toHaveBeenCalled();
    });

    it("marks a lead lost with the reason, kept as typed in the audit row", async () => {
      mockLead.findUniqueOrThrow.mockResolvedValue({
        id: "0193a8b2-0000-7000-8000-0000000000e1",
        status: "CLOSED_LOST",
      });
      const res = await drive({
        from: "NEW",
        status: "CLOSED_LOST",
        reason: "Chose another provider",
      });
      expect(res.status).toBe(200);
      expect(mockLead.updateMany).toHaveBeenCalledWith({
        where: { id: "0193a8b2-0000-7000-8000-0000000000e1", status: "NEW" },
        data: { status: "CLOSED_LOST" },
      });
      expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
      expectLoggedReason("Chose another provider");
    });

    it.each([
      ["NEW", "CONTACTED"],
      ["CONTACTED", "QUALIFIED"],
      ["QUALIFIED", "CLOSED_WON"],
    ])(
      "is not needed to move a lead from %s to %s: the move is logged with the fixed reason",
      async (from, to) => {
        mockLead.findUnique.mockResolvedValue({ status: from });
        const res = await drive({ from, status: to });
        expect(res.status).toBe(200);
        expect(mockLead.updateMany).toHaveBeenCalledWith({
          where: { id: "0193a8b2-0000-7000-8000-0000000000e1", status: from },
          data: { status: to },
        });
        // The row is the one written today, with the constant where the reason goes.
        expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
        expect(mockOpsLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              actorUserId: "op-1",
              actorRole: "ADMIN",
              surface: "leads.manage",
              action: "lead.transition",
              targetKind: "Lead",
              targetId: "0193a8b2-0000-7000-8000-0000000000e1",
              reason: NO_REASON_GIVEN,
              before: { status: from },
              after: { status: to },
            }),
          }),
        );
        expect(NO_REASON_GIVEN).toBe("No reason given");
      },
    );

    it("is kept as typed when one is sent with a move that needs none", async () => {
      const res = await drive({ from: "NEW", status: "CONTACTED", reason });
      expect(res.status).toBe(200);
      expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
      expectLoggedReason(reason);
    });

    it.each([
      ["too short, on a move that needs none", "CONTACTED", "ok"],
      ["too short, on a move to lost", "CLOSED_LOST", "ok"],
      ["empty, on a move that needs none", "CONTACTED", ""],
      ["blank once trimmed, on a move to lost", "CLOSED_LOST", "     "],
      ["not text, on a move that needs none", "CONTACTED", null],
    ])("is refused when it is sent but %s", async (_case, status, sent) => {
      const res = await drive({ from: "NEW", status, reason: sent });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(REFUSED);
      expect(mockLead.updateMany).not.toHaveBeenCalled();
      expect(mockOpsLog.create).not.toHaveBeenCalled();
    });
  });

  it("keeps the rate limit in front of the door", async () => {
    mockLimit.mockResolvedValue(new Response(null, { status: 429 }));
    const res = await drive({ from: "NEW", status: "CONTACTED", reason });
    expect(res.status).toBe(429);
    expect(mockLead.findUnique).not.toHaveBeenCalled();
  });

  it("moves the lead by CAS on its prior status and writes one audit row", async () => {
    const res = await drive({ from: "NEW", status: "CONTACTED", reason });
    expect(res.status).toBe(200);
    expect((await res.json()).lead).toEqual({
      id: "0193a8b2-0000-7000-8000-0000000000e1",
      status: "CONTACTED",
    });
    expect(mockLead.updateMany).toHaveBeenCalledWith({
      where: { id: "0193a8b2-0000-7000-8000-0000000000e1", status: "NEW" },
      data: { status: "CONTACTED" },
    });
    expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
    expect(mockOpsLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actorUserId: "op-1",
          actorRole: "ADMIN",
          surface: "leads.manage",
          action: "lead.transition",
          targetKind: "Lead",
          targetId: "0193a8b2-0000-7000-8000-0000000000e1",
          reason,
          before: { status: "NEW" },
          after: { status: "CONTACTED" },
        }),
      }),
    );
  });

  it("409 LEAD_NOT_CLAIMABLE when another operator moved it first", async () => {
    mockLead.updateMany.mockResolvedValue({ count: 0 });
    const res = await drive({ from: "NEW", status: "CONTACTED", reason });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("LEAD_NOT_CLAIMABLE");
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });

  it("409 LEAD_NOT_CLAIMABLE for a move the flow does not allow", async () => {
    mockLead.findUnique.mockResolvedValue({ status: "CLOSED_WON" });
    const res = await drive({
      from: "CLOSED_WON",
      status: "CLOSED_LOST",
      reason,
    });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("LEAD_NOT_CLAIMABLE");
    expect(mockLead.updateMany).not.toHaveBeenCalled();
  });

  it("409 LEAD_NOT_CLAIMABLE when the confirmed status is stale", async () => {
    // The operator confirmed NEW → Lost; another operator has since moved it to CONTACTED.
    mockLead.findUnique.mockResolvedValue({ status: "CONTACTED" });
    const res = await drive({ from: "NEW", status: "CLOSED_LOST", reason });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("LEAD_NOT_CLAIMABLE");
    expect(mockLead.updateMany).not.toHaveBeenCalled();
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });

  it("refuses a body without the confirmed status", async () => {
    const res = await drive({ status: "CONTACTED", reason });
    expect(res.status).toBe(400);
    expect(mockLead.findUnique).not.toHaveBeenCalled();
  });

  it("404 for a lead that does not exist", async () => {
    mockLead.findUnique.mockResolvedValue(null);
    const res = await drive({ from: "NEW", status: "CONTACTED", reason });
    expect(res.status).toBe(404);
  });
});
