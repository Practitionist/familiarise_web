/**
 * @vitest-environment node
 */

/**
 * Operator onboarding and 2FA reset doors (D7/D8).
 *
 * - POST /api/admin/team/members creates the account through
 *   `auth.api.mockCreateUser` with no headers (a trusted server call), adds the
 *   profile, sends the set-password link and writes one OpsActionLog row.
 * - DELETE /api/admin/team/members/{id}/two-factor removes the second factor,
 *   rotates the password, ends every session and emails a setup link, for
 *   other operators only.
 * - POST /api/admin/team/members/{id}/setup-link re-sends the set-password
 *   email, for operators only.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const mockDb = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  staffProfile: { create: vi.fn() },
  adminProfile: { create: vi.fn() },
  twoFactor: { deleteMany: vi.fn() },
  passkey: { deleteMany: vi.fn() },
  verification: { deleteMany: vi.fn() },
  account: { updateMany: vi.fn() },
  session: { deleteMany: vi.fn() },
  opsActionLog: { create: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: async () => [],
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));

const mockCreateUser = vi.hoisted(() => vi.fn());
const mockRequestPasswordReset = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth", () => ({
  __esModule: true,
  auth: {
    api: {
      createUser: (...a: unknown[]) => mockCreateUser(...a),
      requestPasswordReset: (...a: unknown[]) => mockRequestPasswordReset(...a),
    },
  },
}));

const mockRequireBackofficeSurface = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: (...a: unknown[]) =>
    mockRequireBackofficeSurface(...a),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  staffCreateLimiter: {},
}));
const mockStageSecurityEvent = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {};
  }),
);
vi.mock("../../lib/auth/stage-security-event", () => ({
  __esModule: true,
  stageSecurityEvent: (...a: unknown[]) => mockStageSecurityEvent(...a),
}));
vi.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: vi.fn(),
}));

import bcrypt from "bcrypt";
import { NextRequest } from "next/server";
import { POST as createMember } from "../../app/api/admin/team/members/route";
import { DELETE as resetTwoFactor } from "../../app/api/admin/team/members/[userId]/two-factor/route";
import { POST as resendSetupLink } from "../../app/api/admin/team/members/[userId]/setup-link/route";

const request = (method: string, body: unknown) =>
  new NextRequest("http://localhost/", {
    method,
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireBackofficeSurface.mockResolvedValue({
    session: {
      user: { id: "admin1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  });
  mockDb.$transaction.mockImplementation((fn: (tx: typeof mockDb) => unknown) =>
    fn(mockDb),
  );
  mockDb.opsActionLog.create.mockResolvedValue({ id: "log1" });
});

describe("POST /api/admin/team/members", () => {
  const body = {
    email: "New.Person@Example.com",
    name: "New Person",
    role: "STAFF",
    reason: "Joining support on Monday",
  };

  it("creates a STAFF operator and sends the set-password link", async () => {
    mockDb.user.findUnique.mockResolvedValue(null);
    mockCreateUser.mockResolvedValue({ user: { id: "u1" } });
    mockDb.staffProfile.create.mockResolvedValue({ id: "sp1" });

    const res = await createMember(request("POST", body), {
      params: Promise.resolve({}),
    });

    expect(res.status).toBe(201);
    expect(mockRequireBackofficeSurface).toHaveBeenCalledWith(
      "users.moderate",
      {
        expectUser: true,
      },
    );
    const call = mockCreateUser.mock.calls[0][0];
    expect(call.headers).toBeUndefined();
    expect(call.body).toMatchObject({
      email: "new.person@example.com",
      role: "STAFF",
      data: { emailVerified: true, onboardingCompleted: true },
    });
    expect(call.body.password).toHaveLength(43);
    expect(mockDb.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: {
        emailVerified: true,
        onboardingCompleted: true,
      },
    });
    expect(mockRequestPasswordReset).toHaveBeenCalledWith({
      body: {
        email: "new.person@example.com",
        redirectTo: "/auth/reset-password",
      },
    });
    expect(mockDb.opsActionLog.create).toHaveBeenCalledTimes(1);
    expect(mockDb.opsActionLog.create.mock.calls[0][0].data).toMatchObject({
      action: "team.member.create",
      targetId: "u1",
    });
  });

  it("answers 409 for an address that already has an account", async () => {
    mockDb.user.findUnique.mockResolvedValue({ id: "existing" });
    const res = await createMember(request("POST", body), {
      params: Promise.resolve({}),
    });
    expect(res.status).toBe(409);
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it("refuses a non-operator role", async () => {
    const res = await createMember(request("POST", { ...body, role: "USER" }), {
      params: Promise.resolve({}),
    });
    expect(res.status).toBe(400);
    expect(mockCreateUser).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/admin/team/members/[userId]/two-factor", () => {
  const params = { params: Promise.resolve({ userId: "op1" }) };

  it("removes the second factor, rotates the password and ends every session", async () => {
    mockDb.user.findUnique.mockResolvedValue({
      id: "op1",
      email: "op1@familiarise.test",
      role: "STAFF",
      twoFactorEnabled: true,
    });
    mockDb.account.updateMany.mockResolvedValue({ count: 1 });
    mockDb.twoFactor.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.passkey.deleteMany.mockResolvedValue({ count: 2 });
    mockDb.verification.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.session.deleteMany.mockResolvedValue({ count: 3 });

    const res = await resetTwoFactor(
      request("DELETE", { reason: "Lost phone, verified on a call" }),
      params,
    );

    expect(res.status).toBe(200);
    expect(mockDb.twoFactor.deleteMany).toHaveBeenCalledWith({
      where: { userId: "op1" },
    });
    expect(mockDb.passkey.deleteMany).toHaveBeenCalledWith({
      where: { userId: "op1" },
    });
    expect(mockDb.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { value: { in: ["op1"] } },
          // The codes emailed to the address, stored under hashed identifiers.
          { identifier: { in: [expect.any(String), expect.any(String)] } },
        ],
      },
    });
    expect(mockDb.user.update).toHaveBeenCalledWith({
      where: { id: "op1" },
      data: { twoFactorEnabled: false },
    });
    expect(mockDb.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "op1" },
    });
    const rotation = mockDb.account.updateMany.mock.calls[0][0];
    expect(rotation.where).toEqual({ userId: "op1", providerId: "credential" });
    expect(rotation.data.password).toMatch(/^!disabled:/);
    await expect(
      bcrypt.compare("any password", rotation.data.password),
    ).resolves.toBe(false);
    await expect(res.json()).resolves.toMatchObject({ sessionsRevoked: 3 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRequestPasswordReset).toHaveBeenCalledWith({
      body: {
        email: "op1@familiarise.test",
        redirectTo: "/auth/reset-password",
      },
    });
    expect(mockStageSecurityEvent).toHaveBeenCalledWith(
      expect.anything(),
      "op1",
      { kind: "two-factor-reset-by-admin" },
    );
  });

  it("needs a recently re-authenticated session", async () => {
    mockRequireBackofficeSurface.mockResolvedValue({
      session: {
        user: { id: "admin1", role: "ADMIN" },
        session: { createdAt: new Date(Date.now() - 60 * 60 * 1000) },
      },
    });
    const res = await resetTwoFactor(
      request("DELETE", { reason: "Lost phone, verified on a call" }),
      params,
    );
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      code: "REAUTH_REQUIRED",
    });
    expect(mockDb.twoFactor.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses an administrator resetting their own second factor", async () => {
    const res = await resetTwoFactor(
      request("DELETE", { reason: "Lost phone, verified on a call" }),
      { params: Promise.resolve({ userId: "admin1" }) },
    );
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      code: "SELF_RESET_FORBIDDEN",
      error: expect.stringContaining(
        "Can't use your authenticator or backup codes?",
      ),
    });
    expect(mockDb.twoFactor.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.account.updateMany).not.toHaveBeenCalled();
  });

  it("refuses to touch a customer account", async () => {
    mockDb.user.findUnique.mockResolvedValue({
      id: "op1",
      role: "USER",
      twoFactorEnabled: true,
    });
    const res = await resetTwoFactor(
      request("DELETE", { reason: "Lost phone, verified on a call" }),
      params,
    );
    expect(res.status).toBe(400);
    expect(mockDb.twoFactor.deleteMany).not.toHaveBeenCalled();
  });

  it("requires a reason", async () => {
    const res = await resetTwoFactor(request("DELETE", {}), params);
    expect(res.status).toBe(400);
  });
});

describe("POST /api/admin/team/members/[userId]/setup-link", () => {
  const params = { params: Promise.resolve({ userId: "op1" }) };
  const body = { reason: "First link expired before they used it" };

  it("emails an operator a new set-password link", async () => {
    mockDb.user.findUnique.mockResolvedValue({
      id: "op1",
      email: "op@example.com",
      role: "STAFF",
    });

    const res = await resendSetupLink(request("POST", body), params);

    expect(res.status).toBe(200);
    expect(mockRequireBackofficeSurface).toHaveBeenCalledWith(
      "users.moderate",
      {
        expectUser: true,
      },
    );
    expect(mockRequestPasswordReset).toHaveBeenCalledWith({
      body: { email: "op@example.com", redirectTo: "/auth/reset-password" },
    });
    expect(mockDb.opsActionLog.create.mock.calls[0][0].data).toMatchObject({
      action: "team.member.setup-link",
      targetId: "op1",
    });
  });

  it("answers 404 for a customer account", async () => {
    mockDb.user.findUnique.mockResolvedValue({
      id: "op1",
      email: "customer@example.com",
      role: "USER",
    });
    const res = await resendSetupLink(request("POST", body), params);
    expect(res.status).toBe(404);
    expect(mockRequestPasswordReset).not.toHaveBeenCalled();
  });
});
