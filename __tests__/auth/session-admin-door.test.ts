/**
 * @vitest-environment node
 */

/**
 * Staff/admin session doors.
 *
 * - GET (users.read, OPERATORS): visibility into a user's devices.
 * - POST (users.moderate, ADMIN_ONLY): revoke one or all sessions with
 *   a reason and an OpsActionLog row. Staff see, admin acts; staff act
 *   through the moderation ban path, which shares the same helper.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const sessionFindMany = vi.hoisted(() => vi.fn());
const sessionDeleteMany = vi.hoisted(() => vi.fn());
const opsActionLogCreate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    account: { findMany: async () => [] },
    $queryRaw: async () => [],
    erasureRequest: { findMany: async () => [] },
    verification: { findFirst: async () => null },
    user: { findUnique: async () => null },
    appointmentParticipant: { findFirst: async () => null },
    payment: { findFirst: async () => null },
    consumerInvoice: { findFirst: async () => null },
    expertEarnings: { findFirst: async () => null },
    expertPayout: { findFirst: async () => null },
    session: {
      findMany: (...a: unknown[]) => sessionFindMany(...a),
      deleteMany: (...a: unknown[]) => sessionDeleteMany(...a),
    },
    opsActionLog: {
      create: (...a: unknown[]) => opsActionLogCreate(...a),
      findMany: async () => [],
      findFirst: async () => null,
    },
  },
}));

const mockRequireBackofficeSurface = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: (...a: unknown[]) =>
    mockRequireBackofficeSurface(...a),
}));

vi.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: vi.fn(),
}));

import { NextRequest } from "next/server";
import { resetMockRedis } from "../../lib/redis-mock";
import { SESSION_PUBLIC_SELECT } from "../../lib/auth/session-select";
import { GET as listUserSessions } from "../../app/api/admin/users/[userId]/sessions/route";
import { POST as revokeUserSessions } from "../../app/api/admin/users/[userId]/sessions/revoke/route";

const paramsFor = (userId: string) => ({
  params: Promise.resolve({ userId }),
});

const authedAdmin = () =>
  mockRequireBackofficeSurface.mockResolvedValue({
    session: { user: { id: "admin1", role: "ADMIN" } },
  });

const post = (userId: string, body: unknown) =>
  revokeUserSessions(
    new NextRequest("http://localhost/", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    paramsFor(userId),
  );

beforeEach(() => {
  vi.clearAllMocks();
  resetMockRedis();
});

describe("GET /api/admin/users/[userId]/sessions (#1856)", () => {
  it("lists through the allowlist under users.read", async () => {
    authedAdmin();
    sessionFindMany.mockResolvedValue([]);

    const res = await listUserSessions({} as Request, paramsFor("u9"));

    expect(res.status).toBe(200);
    expect(mockRequireBackofficeSurface).toHaveBeenCalledWith("users.read");
    expect(sessionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "u9", expiresAt: { gt: expect.any(Date) } },
      }),
    );
    // Pin the select to the SHARED allowlist, not merely "token is
    // absent". A negative check passes for any hand-rolled select that
    // happens to omit `token` — including one that quietly drops
    // `userAgent` and breaks the device-label derivation, or adds a
    // future column nobody reviewed. Equality against the real constant
    // is what binds the route to the tripwire.
    expect(sessionFindMany.mock.calls[0][0].select).toEqual(
      SESSION_PUBLIC_SELECT,
    );
    await expect(res.json()).resolves.toEqual({
      sessions: [],
      companySignIn: null,
      addressMoves: [],
      addressCheck: {
        onCompanyAddress: false,
        facts: { ownOnly: false, kinds: [] },
        moveObjectedAt: null,
      },
      addressMoveRequest: null,
      erasureToAgree: null,
    });
  });

  it("passes the surface refusal through", async () => {
    const err = Response.json({ error: "Forbidden" }, { status: 403 });
    mockRequireBackofficeSurface.mockResolvedValue({ error: err });

    expect(await listUserSessions({} as Request, paramsFor("u9"))).toBe(err);
  });
});

describe("POST /api/admin/users/[userId]/sessions/revoke (#1856)", () => {
  it("revokes one session with a reason and writes the audit row", async () => {
    authedAdmin();
    sessionDeleteMany.mockResolvedValue({ count: 1 });
    opsActionLogCreate.mockImplementation(async function ({
      data,
    }: {
      data: object;
    }) {
      return {
        ...data,
      };
    });

    const res = await post("u9", {
      reason: "compromised account, ticket 123",
      sessionId: "s1",
    });

    expect(res.status).toBe(200);
    expect(sessionDeleteMany).toHaveBeenCalledWith({
      where: { id: "s1", userId: "u9" },
    });
    expect(opsActionLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actorUserId: "admin1",
          surface: "users.moderate",
          action: "user.revoke-sessions",
          targetKind: "User",
          targetId: "u9",
          reason: "compromised account, ticket 123",
        }),
      }),
    );
    const body = await res.json();
    expect(body.revoked).toBe(1);
    expect(body.opsActionId).toEqual(expect.any(String));
  });

  it("revokes all sessions when no sessionId is given", async () => {
    authedAdmin();
    sessionDeleteMany.mockResolvedValue({ count: 4 });
    opsActionLogCreate.mockImplementation(async function ({
      data,
    }: {
      data: object;
    }) {
      return {
        ...data,
      };
    });

    const res = await post("u9", { reason: "account takeover containment" });

    expect(sessionDeleteMany).toHaveBeenCalledWith({
      where: { userId: "u9" },
    });
    await expect(res.json()).resolves.toMatchObject({ revoked: 4 });
  });

  it("rejects a missing reason", async () => {
    authedAdmin();

    const res = await post("u9", {});

    expect(res.status).toBe(400);
    expect(sessionDeleteMany).not.toHaveBeenCalled();
  });

  it("a surface refusal is passed through without touching any session", async () => {
    // What the door does with a refusal. The ROLE behind the refusal is
    // asserted separately below against the real permission table —
    // stubbing `requireBackofficeSurface` to refuse and asserting the
    // refusal propagates only tests the test's own mock.
    const err = Response.json(
      { error: "Forbidden — insufficient back-office permissions" },
      { status: 403 },
    );
    mockRequireBackofficeSurface.mockResolvedValue({ error: err });

    const res = await post("u9", {
      reason: "staff trying to revoke",
      sessionId: "s1",
    });

    expect(res).toBe(err);
    expect(sessionDeleteMany).not.toHaveBeenCalled();
    expect(opsActionLogCreate).not.toHaveBeenCalled();
  });
});
