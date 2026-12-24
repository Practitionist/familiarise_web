/**
 * @vitest-environment node
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  flush: vi.fn(async () => true),
}));

vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: vi.fn(async function () {
    return { user: { id: "u1", name: "U" } };
  }),
}));

vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  spamLimiter: {},
  applyRateLimit: vi.fn(async () => null),
}));

vi.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyFeedbackReceived: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { platformFeedback: { create: vi.fn() } },
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/user/feedbacks/route";

describe("POST /api/user/feedbacks validation", () => {
  it("answers bad input with the coded envelope and no raw issue list", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/user/feedbacks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.code).toBe("VALIDATION_FAILED");
    expect(json).not.toHaveProperty("details");
  });
});
