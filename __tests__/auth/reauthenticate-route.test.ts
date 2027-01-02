/**
 * @vitest-environment node
 */

/**
 * POST /api/user/reauthenticate: password for everyone, password plus TOTP for
 * operators, and a CAS stamp of `reauthenticatedAt` on the caller's session.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { APIError } from "better-auth/api";
import { NextRequest } from "next/server";
import { isFreshSession, requireFreshSession } from "@/lib/auth/step-up";

const mockDb = vi.hoisted(() => ({
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(mockDb),
  account: { findFirst: vi.fn() },
  session: { updateMany: vi.fn() },
  twoFactor: {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));

const mockVerifyPassword = vi.hoisted(() => vi.fn());
const mockVerifyTOTP = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth", () => ({
  __esModule: true,
  auth: {
    api: {
      verifyPassword: (...a: unknown[]) => mockVerifyPassword(...a),
      verifyTOTP: (...a: unknown[]) => mockVerifyTOTP(...a),
    },
  },
}));

const mockRequireApiAuth = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: (opts: unknown) => mockRequireApiAuth(opts),
}));
const mockStageNotice = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/stage-security-event", () => ({
  stageSecurityEvent: (...a: unknown[]) => mockStageNotice(...a),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  reauthLimiter: {},
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

import { POST } from "@/app/api/user/reauthenticate/route";

const call = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/user/reauthenticate", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

function signedIn(role: string) {
  mockRequireApiAuth.mockResolvedValue({
    session: {
      user: { id: "u1", role },
      session: { id: "s1", createdAt: new Date() },
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.account.findFirst.mockResolvedValue({ id: "acc" });
  mockDb.session.updateMany.mockResolvedValue({ count: 1 });
  mockVerifyPassword.mockResolvedValue({ status: true });
  mockVerifyTOTP.mockResolvedValue({});
  mockDb.twoFactor.findUnique.mockResolvedValue({ lockedUntil: null });
  mockDb.twoFactor.update.mockResolvedValue({ failedVerificationCount: 1 });
  mockDb.twoFactor.updateMany.mockResolvedValue({ count: 1 });
  mockStageNotice.mockResolvedValue({});
});

it.each([
  ["an empty code", { password: "pw", totpCode: "" }, "TOTP_REQUIRED"],
  ["a short code", { password: "pw", totpCode: "123" }, "TOTP_REQUIRED"],
  ["no code", { password: "pw" }, "TOTP_REQUIRED"],
  ["no password", { password: "", totpCode: "" }, "INVALID_BODY"],
])(
  "an operator with %s is asked for what is missing",
  async (_, body, code) => {
    signedIn("STAFF");
    const res = await call(body);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      code,
      error:
        code === "TOTP_REQUIRED"
          ? "Enter the 6-digit code from your authenticator app."
          : "Enter your password.",
    });
    expect(mockVerifyPassword).not.toHaveBeenCalled();
  },
);

describe("step-up two-factor lockout", () => {
  it("checks the caller's expected user", async () => {
    signedIn("LEARNER");
    await call({ password: "pw" });
    expect(mockRequireApiAuth).toHaveBeenCalledWith({ expectUser: true });
  });

  it("refuses an operator whose two-factor is locked, without checking the code", async () => {
    signedIn("STAFF");
    mockDb.twoFactor.findUnique.mockResolvedValue({
      lockedUntil: new Date(Date.now() + 60_000),
    });
    const res = await call({ password: "pw", totpCode: "123456" });
    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({
      code: "ACCOUNT_TEMPORARILY_LOCKED",
    });
    expect(mockVerifyTOTP).not.toHaveBeenCalled();
    expect(mockDb.session.updateMany).not.toHaveBeenCalled();
  });

  it("counts a wrong code and locks on the tenth, staging the user's notice with the lock", async () => {
    signedIn("STAFF");
    mockVerifyTOTP.mockRejectedValue(new APIError("UNAUTHORIZED"));
    mockDb.twoFactor.update.mockResolvedValue({ failedVerificationCount: 10 });

    const res = await call({ password: "pw", totpCode: "123456" });

    expect(res.status).toBe(400);
    expect(mockDb.twoFactor.update).toHaveBeenCalledWith({
      where: { userId: "u1" },
      data: { failedVerificationCount: { increment: 1 } },
      select: { failedVerificationCount: true },
    });
    expect(mockDb.twoFactor.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lockedUntil: expect.any(Date) }),
      }),
    );
    const { lockedUntil } = mockDb.twoFactor.updateMany.mock.calls[0][0].data;
    expect(mockStageNotice.mock.calls).toEqual([
      [mockDb, "u1", { kind: "two-factor-locked", lockedUntil }],
    ]);
  });

  it("still counts a wrong code when the lockout notice cannot be staged", async () => {
    signedIn("STAFF");
    mockVerifyTOTP.mockRejectedValue(new APIError("UNAUTHORIZED"));
    mockDb.twoFactor.update.mockResolvedValue({ failedVerificationCount: 10 });
    mockStageNotice.mockRejectedValue(new Error("outbox write failed"));

    const res = await call({ password: "pw", totpCode: "123456" });

    expect(res.status).toBe(400);
    // Once in the transaction that rolled back, once on its own.
    expect(mockDb.twoFactor.update).toHaveBeenCalledTimes(2);
    expect(mockDb.twoFactor.updateMany).toHaveBeenCalledTimes(2);
  });

  it("does not count an unreadable two-factor secret as a wrong code", async () => {
    signedIn("STAFF");
    mockVerifyTOTP.mockRejectedValue(
      new APIError("UNPROCESSABLE_ENTITY", {
        code: "TWO_FACTOR_SECRET_UNREADABLE",
      }),
    );
    const res = await call({ password: "pw", totpCode: "123456" });
    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toMatchObject({
      code: "TWO_FACTOR_SECRET_UNREADABLE",
      error: expect.stringContaining("Ask an administrator"),
    });
    expect(mockDb.twoFactor.update).not.toHaveBeenCalled();
    expect(mockDb.session.updateMany).not.toHaveBeenCalled();
  });

  it("tells an operator with no authenticator to set one up, and counts nothing", async () => {
    signedIn("STAFF");
    mockVerifyTOTP.mockRejectedValue(
      new APIError("BAD_REQUEST", { code: "TOTP_NOT_ENABLED" }),
    );
    const res = await call({ password: "pw", totpCode: "123456" });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "TOTP_NOT_ENABLED",
      error: expect.stringContaining("Set up an authenticator app"),
    });
    expect(mockDb.twoFactor.update).not.toHaveBeenCalled();
    expect(mockDb.session.updateMany).not.toHaveBeenCalled();
  });

  it("resets the failure count after a correct code", async () => {
    signedIn("STAFF");
    const res = await call({ password: "pw", totpCode: "123456" });
    expect(res.status).toBe(200);
    expect(mockDb.twoFactor.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
      data: { failedVerificationCount: 0 },
    });
  });
});

describe("POST /api/user/reauthenticate", () => {
  it("stamps the current session after a correct password", async () => {
    signedIn("LEARNER");
    const res = await call({ password: "pw" });
    expect(res.status).toBe(200);
    expect(mockDb.session.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", userId: "u1" },
      data: { reauthenticatedAt: expect.any(Date) },
    });
    expect(mockVerifyTOTP).not.toHaveBeenCalled();
  });

  it("refuses a wrong password without stamping", async () => {
    signedIn("LEARNER");
    mockVerifyPassword.mockRejectedValue(new APIError("BAD_REQUEST"));
    const res = await call({ password: "nope" });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      code: "INVALID_PASSWORD",
    });
    expect(mockDb.session.updateMany).not.toHaveBeenCalled();
  });

  it("tells a social-only user to sign in again", async () => {
    signedIn("LEARNER");
    mockDb.account.findFirst.mockResolvedValue(null);
    const res = await call({ password: "pw" });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "NO_PASSWORD" });
  });

  it("requires a TOTP code from an operator and checks it", async () => {
    signedIn("ADMIN");
    const missing = await call({ password: "pw" });
    expect(missing.status).toBe(400);
    await expect(missing.json()).resolves.toMatchObject({
      code: "TOTP_REQUIRED",
    });

    mockVerifyTOTP.mockRejectedValueOnce(new APIError("UNAUTHORIZED"));
    const wrong = await call({ password: "pw", totpCode: "000000" });
    expect(wrong.status).toBe(400);
    await expect(wrong.json()).resolves.toMatchObject({ code: "INVALID_CODE" });
    expect(mockDb.session.updateMany).not.toHaveBeenCalled();

    const ok = await call({ password: "pw", totpCode: "123456" });
    expect(ok.status).toBe(200);
    expect(mockVerifyTOTP).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: { code: "123456" } }),
    );
  });

  it("answers 401 when the session row is gone", async () => {
    signedIn("LEARNER");
    mockDb.session.updateMany.mockResolvedValue({ count: 0 });
    const res = await call({ password: "pw" });
    expect(res.status).toBe(401);
  });
});

describe("step-up freshness", () => {
  const now = Date.now();
  it("uses the later of creation and re-authentication", () => {
    const old = new Date(now - 20 * 60 * 1000);
    expect(isFreshSession({ createdAt: old })).toBe(false);
    expect(
      isFreshSession({ createdAt: old, reauthenticatedAt: new Date() }),
    ).toBe(true);
  });

  it("answers a typed 403 when stale", async () => {
    const res = requireFreshSession({
      session: { createdAt: new Date(now - 16 * 60 * 1000) },
    });
    expect(res?.status).toBe(403);
    await expect(res?.json()).resolves.toMatchObject({
      code: "REAUTH_REQUIRED",
    });
    expect(
      requireFreshSession({ session: { createdAt: new Date() } }),
    ).toBeNull();
  });
});
