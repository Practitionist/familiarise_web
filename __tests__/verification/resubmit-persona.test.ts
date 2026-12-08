/**
 * @jest-environment node
 */

/**
 * Resubmitting verification is gated by the expert profile, never the role
 * value: an ORG_WORKSPACE account that holds an expert profile may resubmit.
 */

import { NextRequest } from "next/server";

const mockGetSession = jest.fn();
const mockFindUser = jest.fn();
const mockSubmit = jest.fn();

jest.mock("@/lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  verificationSubmitLimiter: {},
}));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: (...args: unknown[]) => mockFindUser(...args) },
  },
}));
jest.mock("@/lib/verification/submit-request", () => ({
  submitVerificationRequest: (...args: unknown[]) => mockSubmit(...args),
  SUBMIT_REFUSAL_STATUS: {},
}));
jest.mock("@/lib/verification/notify-admins", () => ({
  attemptBellsAfterResponse: async () => undefined,
}));

import { POST } from "@/app/api/verification/resubmit/route";

const request = () =>
  new NextRequest("https://x.test/api/verification/resubmit", {
    method: "POST",
    body: JSON.stringify({ notes: "Fixed the certificate" }),
  });

// The route's own select reads only the expert profile.
function userRow(role: string, expertProfile: unknown) {
  mockFindUser.mockImplementation(
    async (args: { select: Record<string, unknown> }) => {
      expect(Object.keys(args.select)).toEqual(["expertProfile"]);
      return { role, expertProfile };
    },
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "u1" } });
  mockSubmit.mockResolvedValue({
    ok: true,
    staged: [],
    verificationId: "v2",
    round: 2,
  });
});

describe("POST /api/verification/resubmit", () => {
  it("admits an ORG_WORKSPACE account that holds a rejected expert profile", async () => {
    userRow("ORG_WORKSPACE", { id: "cp1", verificationStatus: "REJECTED" });
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(mockSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", consultantProfileId: "cp1" }),
    );
  });

  it("refuses an account with no expert profile, whatever its role", async () => {
    userRow("CONSULTANT", null);
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});
