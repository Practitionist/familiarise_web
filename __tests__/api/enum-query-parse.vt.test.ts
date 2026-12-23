/** @vitest-environment node */
/** Query values that name an enum are parsed at the edge: an unknown one is a 400 with a code. */
import { beforeEach, describe, expect, it, vi } from "vitest";
const mockUserFindMany = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const mockRead = vi.hoisted(() => vi.fn().mockResolvedValue({ rows: [] }));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findMany: (...a: unknown[]) => mockUserFindMany(...a),
      count: vi.fn().mockResolvedValue(0),
    },
    learnerProfile: {
      findUnique: vi.fn().mockResolvedValue({ userId: "u-1" }),
    },
    orgMembership: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn().mockResolvedValue({ user: { id: "u-a", role: "ADMIN" } }),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: vi.fn().mockResolvedValue({
    session: {
      user: { id: "u-1", role: "USER", learnerProfileId: "ce-1" },
    },
  }),
  isPrivileged: () => false,
  forbiddenResponse: vi.fn(),
}));
vi.mock("@/lib/api/scope/parse", () => ({
  resolveOrgScope: () => ({ ok: true, scope: { kind: "personal" } }),
}));
vi.mock("@/lib/data/consultee-payments", async () => ({
  ...(await vi.importActual<typeof import("@/lib/data/consultee-payments")>(
    "@/lib/data/consultee-payments",
  )),
  readConsulteePayments: (...a: unknown[]) => mockRead(...a),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { GET as listUsers } from "@/app/api/user/route";
import { GET as consulteePayments } from "@/app/api/dashboard/consultee/[consulteeId]/payments/route";

const usersAt = (q: string) =>
  listUsers(new NextRequest(`http://localhost/api/user?${q}`));
const paymentsAt = (q: string) =>
  consulteePayments(
    new Request(`http://localhost/api/dashboard/consultee/ce-1/payments?${q}`),
    { params: Promise.resolve({ consulteeId: "ce-1" }) },
  );

beforeEach(() => vi.clearAllMocks());

describe("GET /api/user", () => {
  it.each(["role=bogus", "page=0", "limit=500"])(
    "refuses %s with 400",
    async (q) => {
      const res = await usersAt(q);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "INVALID_QUERY" });
      expect(mockUserFindMany).not.toHaveBeenCalled();
    },
  );

  it("reads a real role", async () => {
    expect((await usersAt("role=USER")).status).toBe(200);
    expect(mockUserFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { role: "USER" } }),
    );
  });
});

describe("GET consultee payments", () => {
  it.each(["status=bogus", "range=forever"])(
    "refuses %s with 400",
    async (q) => {
      const res = await paymentsAt(q);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "INVALID_QUERY" });
      expect(mockRead).not.toHaveBeenCalled();
    },
  );

  it("passes a real filter through", async () => {
    expect((await paymentsAt("status=paid&range=90d")).status).toBe(200);
    expect(mockRead).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({ status: "paid", range: "90d" }),
      }),
    );
  });
});
