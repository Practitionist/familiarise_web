/**
 * @vitest-environment node
 */

/** Topics are read-only over the API, and a custom skill needs a signed-in user, onboarded or not. */

import { beforeEach, expect, it, vi } from "vitest";
const mockAuth = vi.hoisted(() => vi.fn());
const mockLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", () => ({ requireApiAuth: () => mockAuth() }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: (...args: unknown[]) => mockLimit(...args),
  skillTagLimiter: "skill-tag",
}));
vi.mock("@/lib/data/taxonomy", () => ({
  getTags: vi.fn(),
  purgeTaxonomy: vi.fn(),
}));

import { NextRequest, NextResponse } from "next/server";
import { POST } from "@/app/api/user/content/tags/route";
import * as topics from "@/app/api/user/content/topics/route";

const addSkill = () =>
  POST(
    new NextRequest("http://x/api/user/content/tags", {
      method: "POST",
      body: JSON.stringify({ name: "" }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({
    session: { user: { id: "u-1", onboardingCompleted: false } },
  });
  mockLimit.mockResolvedValue(null);
});

it("exports no topic write", () => {
  expect(Object.keys(topics)).toEqual(["GET"]);
});

it("reads the skill of a signed-in user who has not finished onboarding", async () => {
  // The guards passed: the answer is about the empty name.
  expect((await addSkill()).status).toBe(400);
  expect(mockLimit).toHaveBeenCalledWith("skill-tag", "u-1");
});

it.each([
  [401, () => mockAuth.mockResolvedValue({ error: refusal(401) })],
  [429, () => mockLimit.mockResolvedValue(refusal(429))],
])("answers %i before it reads the skill", async (status, arrange) => {
  arrange();
  expect((await addSkill()).status).toBe(status);
});

const refusal = (status: number) => NextResponse.json({}, { status });
