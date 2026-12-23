/**
 * @vitest-environment node
 */

/**
 * Both verification write routes are gated by the caller's own expert
 * profile, never the persona role value, and refuse a back-office account:
 * an ORG_WORKSPACE expert may file, a STAFF or ADMIN holding a profile may not.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetSession = vi.hoisted(() => vi.fn());
const mockFindUser = vi.hoisted(() => vi.fn());
const mockFindExpert = vi.hoisted(() => vi.fn());
const mockSubmit = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  verificationSubmitLimiter: {},
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: (...args: unknown[]) => mockFindUser(...args) },
    expertProfile: {
      findUnique: (...args: unknown[]) => mockFindExpert(...args),
    },
    expertProfileVerification: { findUnique: async () => ({ id: "v2" }) },
  },
}));
vi.mock("@/lib/verification/submit-request", () => ({
  submitVerificationRequest: (...args: unknown[]) => mockSubmit(...args),
  SUBMIT_REFUSAL_STATUS: {},
}));
vi.mock("@/lib/verification/notify-admins", () => ({
  attemptBellsAfterResponse: async () => undefined,
}));

import { POST as resubmit } from "@/app/api/verification/resubmit/route";
import { POST as submit } from "@/app/api/verification/submit/route";

const request = (path: string, body: unknown) =>
  new NextRequest(`https://x.test/api/verification/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });

const rejected = { id: "cp1", verificationStatus: "REJECTED" };

// Each route's own select, answered with the caller's live role and profile.
function caller(role: string, expertProfile: typeof rejected | null) {
  mockFindUser.mockImplementation(
    async (args: { select: Record<string, unknown> }) => {
      expect(Object.keys(args.select).sort()).toEqual([
        "expertProfile",
        "role",
      ]);
      return { role, expertProfile };
    },
  );
  mockFindExpert.mockImplementation(
    async (args: { select: { user?: unknown } }) => {
      expect(args.select.user).toEqual({ select: { role: true } });
      return expertProfile ? { ...expertProfile, user: { role } } : null;
    },
  );
}

const doors = [
  ["resubmit", () => resubmit(request("resubmit", { notes: "Fixed" }))],
  ["submit", () => submit(request("submit", { notes: "Fixed" }))],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "u1" } });
  mockSubmit.mockResolvedValue({
    ok: true,
    staged: [],
    verificationId: "v2",
    round: 2,
  });
});

describe.each(doors)("POST /api/verification/%s", (_door, call) => {
  it("admits an ORG_WORKSPACE account that holds a rejected expert profile", async () => {
    caller("ORG_WORKSPACE", rejected);
    const res = await call();
    expect(res.status).toBe(200);
    expect(mockSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", expertProfileId: "cp1" }),
    );
  });

  it.each(["STAFF", "ADMIN"])(
    "refuses a %s account even when it holds an expert profile",
    async (role) => {
      caller(role, rejected);
      const res = await call();
      expect(res.status).toBe(403);
      expect(mockSubmit).not.toHaveBeenCalled();
    },
  );
});

it("resubmit refuses an account with no expert profile, whatever its role", async () => {
  caller("CONSULTANT", null);
  const res = await resubmit(request("resubmit", { notes: "Fixed" }));
  expect(res.status).toBe(403);
  expect(mockSubmit).not.toHaveBeenCalled();
});
