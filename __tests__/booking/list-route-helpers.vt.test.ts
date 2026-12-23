/**
 * @vitest-environment node
 */

/**
 * The consultation and mentorship request lists answer their page meta and
 * their 500 through one body, and open a status PATCH through one gate: the
 * auth refusal, the event mutation limit, then the JSON body.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockRequireApiAuth = vi.hoisted(() => vi.fn());
const mockApplyRateLimit = vi.hoisted(() => vi.fn());
const mockCapture = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: (...a: unknown[]) => mockRequireApiAuth(...a),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: (...a: unknown[]) => mockApplyRateLimit(...a),
  eventMutationLimiter: { name: "eventMutation" },
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: (...a: unknown[]) => mockCapture(...a),
}));

import { NextRequest, NextResponse } from "next/server";
import {
  bookingListFailure,
  openEventMutation,
  pageMeta,
} from "@/lib/api/bookings/list-route";

const patch = (body: string) =>
  new NextRequest("http://localhost/api/bookings/consultations", {
    method: "PATCH",
    body,
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mockRequireApiAuth.mockResolvedValue({ session: { user: { id: "u1" } } });
  mockApplyRateLimit.mockResolvedValue(null);
});

describe("pageMeta", () => {
  it("counts the pages up", () => {
    expect(pageMeta(25, 2, 10)).toEqual({
      total: 25,
      page: 2,
      limit: 10,
      totalPages: 3,
    });
    expect(pageMeta(0, 1, 10).totalPages).toBe(0);
  });
});

describe("bookingListFailure", () => {
  it.each(["consultations", "subscriptions"] as const)(
    "reports once under bookings and answers the %s sentence",
    async (noun) => {
      const boom = new Error("boom");

      const res = bookingListFailure(boom, noun);

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: `An error occurred while fetching ${noun}`,
      });
      expect(mockCapture).toHaveBeenCalledWith(boom, {
        tags: { subsystem: "bookings" },
      });
    },
  );
});

describe("openEventMutation", () => {
  it("answers the auth refusal as is, and applies no limit", async () => {
    mockRequireApiAuth.mockResolvedValue({
      error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });

    const out = await openEventMutation(patch("{}"));

    if (out.ok) throw new Error("expected a refusal");
    expect(out.response.status).toBe(401);
    expect(mockApplyRateLimit).not.toHaveBeenCalled();
  });

  it("limits per user under the event mutation limiter before reading the body", async () => {
    mockApplyRateLimit.mockResolvedValue(
      NextResponse.json({ error: "Slow down" }, { status: 429 }),
    );

    const out = await openEventMutation(patch("{"));

    if (out.ok) throw new Error("expected a refusal");
    expect(out.response.status).toBe(429);
    expect(mockApplyRateLimit).toHaveBeenCalledWith(
      { name: "eventMutation" },
      "u1",
    );
  });

  it("answers 400 MALFORMED_JSON for a body that is not JSON, and hands back the parsed body otherwise", async () => {
    const bad = await openEventMutation(patch("{"));
    if (bad.ok) throw new Error("expected a refusal");
    expect(bad.response.status).toBe(400);
    expect((await bad.response.json()).code).toBe("MALFORMED_JSON");

    const good = await openEventMutation(patch(JSON.stringify({ id: "c-1" })));
    expect(good).toMatchObject({
      ok: true,
      session: { user: { id: "u1" } },
      body: { id: "c-1" },
    });
  });
});
