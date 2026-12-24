/**
 * @vitest-environment node
 */

/**
 * A review DELETE opens through one gate: the auth refusal, then the review
 * write limit, each answered as is, before the review is read.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockRequireApiAuth = vi.hoisted(() => vi.fn());
const mockApplyRateLimit = vi.hoisted(() => vi.fn());
const mockFindReview = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: (...a: unknown[]) => mockRequireApiAuth(...a),
  checkOwnership: vi.fn(),
  forbiddenResponse: vi.fn(),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: (...a: unknown[]) => mockApplyRateLimit(...a),
  reviewWriteLimiter: { name: "reviewWrite" },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertReview: { findUnique: (...a: unknown[]) => mockFindReview(...a) },
  },
}));
vi.mock("@/lib/reviews", () => ({
  recomputeConsultantRating: vi.fn(),
}));
vi.mock("@/lib/data/public-cache", () => ({
  purgeReviewSurfaces: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest, NextResponse } from "next/server";
import { DELETE } from "@/app/api/user/reviews/[id]/route";

const params = { params: Promise.resolve({ id: "rv-1" }) };
const request = (method: string) =>
  new NextRequest("http://localhost/api/user/reviews/rv-1", { method });

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireApiAuth.mockResolvedValue({ session: { user: { id: "u1" } } });
  mockApplyRateLimit.mockResolvedValue(null);
  mockFindReview.mockResolvedValue(null);
});

describe.each([["DELETE", () => DELETE(request("DELETE"), params)]])(
  "%s a review",
  (_name, call) => {
    it("answers the auth refusal as is and applies no limit", async () => {
      mockRequireApiAuth.mockResolvedValue({
        error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
      });

      const res = await call();

      expect(res.status).toBe(401);
      expect(mockApplyRateLimit).not.toHaveBeenCalled();
      expect(mockFindReview).not.toHaveBeenCalled();
    });

    it("limits per user under the review write limiter and answers the limit as is", async () => {
      mockApplyRateLimit.mockResolvedValue(
        NextResponse.json({ error: "Slow down" }, { status: 429 }),
      );

      const res = await call();

      expect(res.status).toBe(429);
      expect(mockApplyRateLimit).toHaveBeenCalledWith(
        { name: "reviewWrite" },
        "reviews:u1",
      );
      expect(mockFindReview).not.toHaveBeenCalled();
    });

    it("reads the review named in the route and answers 404 when it is gone", async () => {
      const res = await call();

      expect(res.status).toBe(404);
      expect(mockFindReview.mock.calls[0][0].where).toEqual({ id: "rv-1" });
    });
  },
);
