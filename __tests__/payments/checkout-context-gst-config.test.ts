/**
 * @vitest-environment node
 */

// Invariant: a malformed PLATFORM_GSTIN answers the checkout context read with the
// typed 503 GST_CONFIG_INVALID and never reaches Sentry.

import { afterEach, expect, it, vi } from "vitest";
const mockCapture = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  captureException: (...a: unknown[]) => mockCapture(...a),
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "user_1" } }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  checkoutContextLimiter: {},
}));
vi.mock("@/lib/referrals/service", () => ({
  getUserCredits: async () => ({ totalAvailable: 0 }),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { GET } from "@/app/api/checkout/context/route";

afterEach(() => {
  delete process.env.PLATFORM_GSTIN;
});

it("answers 503 GST_CONFIG_INVALID on a wrong-state GSTIN, with no Sentry event", async () => {
  process.env.PLATFORM_GSTIN = "29ABCDE1234F1Z5";
  const response = await GET();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "GST_CONFIG_INVALID" });
  expect(mockCapture).not.toHaveBeenCalled();
});
