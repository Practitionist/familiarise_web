/**
 * @vitest-environment node
 */

/**
 * "Get paid now" and its preview give a payee the same answer whether payouts are stopped for everyone or
 * paused for them alone: status, headers and body are identical, so the answer never says which.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockControls = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
}));
const mockProfile = vi.hoisted(() => ({
  payoutsPausedAt: null as Date | null,
}));

vi.mock("../../../lib/prisma", () => ({
  __esModule: true,
  default: {
    platformPayoutConfig: { findUnique: async () => mockControls.row },
    expertProfile: {
      findUnique: async () => ({
        id: "cp_1",
        payoutsPausedAt: mockProfile.payoutsPausedAt,
      }),
    },
  },
}));
vi.mock("../../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: {
      user: { id: "user_1" },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "user_1" } }),
}));
vi.mock("../../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));
vi.mock("../../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  moneyOpsLimiter: {},
}));
vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));

import { POST } from "../../../app/api/expert/payouts/instant/route";
import { GET as preview } from "../../../app/api/expert/payouts/instant/preview/route";

const STOPPED_ROW = {
  id: "singleton",
  payoutsStopped: true,
  autoApproveLimitPaise: 0,
  perPayoutCapPaise: 500_000,
  platformDailyCapPaise: 2_500_000,
  expertDailyCapPaise: 1_000_000,
  updatedAt: new Date(0),
};

async function answer(door: () => Promise<Response> = POST) {
  const res = await door();
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body: await res.json(),
  };
}

beforeEach(() => {
  vi.stubEnv("PAYMENTS_LIVE_FROM", "2026-12-31T00:00:00+05:30");
  mockControls.row = null;
  mockProfile.payoutsPausedAt = null;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("answers a stop and a pause identically: 409 PAYOUTS_PAUSED, the same headers and body", async () => {
  mockControls.row = STOPPED_ROW;
  const stopped = await answer();

  mockControls.row = null;
  mockProfile.payoutsPausedAt = new Date();
  const paused = await answer();

  expect(stopped).toEqual(paused);
  expect(paused).toMatchObject({
    status: 409,
    body: {
      code: "PAYOUTS_PAUSED",
      error:
        "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.",
      reason: null,
    },
  });
});

it("the preview answers a stop and a pause exactly as the request does", async () => {
  mockControls.row = STOPPED_ROW;
  const stopped = await answer(preview);
  const request = await answer();

  mockControls.row = null;
  mockProfile.payoutsPausedAt = new Date();
  const paused = await answer(preview);

  expect(stopped).toEqual(paused);
  expect(paused).toEqual(request);
});
