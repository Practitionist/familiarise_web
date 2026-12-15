/**
 * @jest-environment node
 */

/**
 * A review PUT and DELETE open through one gate: the auth refusal, then the
 * review write limit, each answered as is, before the review is read.
 */

const mockRequireApiAuth = jest.fn();
const mockApplyRateLimit = jest.fn();
const mockFindReview = jest.fn();
jest.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: (...a: unknown[]) => mockRequireApiAuth(...a),
  checkOwnership: jest.fn(),
  forbiddenResponse: jest.fn(),
}));
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: (...a: unknown[]) => mockApplyRateLimit(...a),
  reviewWriteLimiter: { name: "reviewWrite" },
}));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertReview: { findUnique: (...a: unknown[]) => mockFindReview(...a) },
  },
}));
jest.mock("@/lib/reviews", () => ({
  recomputeConsultantRating: jest.fn(),
  ModeratedReviewError: class extends Error {},
  resolveRatingCausePatch: jest.fn(),
}));
jest.mock("@/lib/data/public-cache", () => ({
  purgeReviewSurfaces: jest.fn(),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

import { NextRequest, NextResponse } from "next/server";
import { DELETE, PUT } from "@/app/api/user/reviews/[id]/route";

const params = { params: Promise.resolve({ id: "rv-1" }) };
const request = (method: string) =>
  new NextRequest("http://localhost/api/user/reviews/rv-1", {
    method,
    body: method === "PUT" ? JSON.stringify({}) : undefined,
  });

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireApiAuth.mockResolvedValue({ session: { user: { id: "u1" } } });
  mockApplyRateLimit.mockResolvedValue(null);
  mockFindReview.mockResolvedValue(null);
});

describe.each([
  ["PUT", () => PUT(request("PUT"), params)],
  ["DELETE", () => DELETE(request("DELETE"), params)],
])("%s a review", (_name, call) => {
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
});
