/**
 * Imported for its effect, ahead of `processApprovedPayouts`: live payouts are
 * on, the balance pre-flight passes, Redis is present and healthy (a lock is
 * granted) and the payout notice is a spy. Exports the one approved payout the
 * disbursement suites send and the `fetch` stub the gateway client goes through.
 */
import { vi, type Mock } from "vitest";
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));
vi.mock("../../lib/payments/payouts/balance-preflight", () => ({
  assertPayoutBalance: vi.fn().mockResolvedValue({ ok: true }),
}));
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn().mockResolvedValue("tok"),
  releaseLock: vi.fn().mockResolvedValue(undefined),
  isMockRedis: vi.fn().mockReturnValue(false),
  checkRedisHealth: vi.fn().mockResolvedValue(true),
  isRedisCircuitOpen: vi.fn().mockReturnValue(false),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyPayoutProcessed: vi.fn(),
}));

/** Swap the global fetch for a mock WITHOUT any-casting through globals. */
export function stubGlobalFetch(mock: Mock): void {
  Object.defineProperty(globalThis, "fetch", {
    value: mock,
    configurable: true,
    writable: true,
  });
}

/** The RazorpayX credentials and a gateway that accepts every call; returns the `fetch` spy. */
export function stubRazorpayXGateway(): Mock {
  process.env.RAZORPAY_KEY_ID = "k";
  process.env.RAZORPAY_SECRET = "s";
  process.env.RAZORPAYX_KEY_SECRET = "x";
  process.env.RAZORPAYX_KEY_ID = "kx";
  process.env.RAZORPAYX_WEBHOOK_SECRET = "wh";
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "acc";
  process.env.PAYMENTS_LIVE_FROM = "2026-12-31T00:00:00+05:30";
  const gatewayFetch = vi
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ id: "pout_x" }) });
  stubGlobalFetch(gatewayFetch);
  return gatewayFetch;
}

/** An APPROVED ₹5,000 payout, below the FY threshold: zero TDS, the gateway gets the full amount. */
export const APPROVED = {
  id: "po_1",
  expertProfileId: "cprof_1",
  amountPaise: 500000,
  provider: "RAZORPAY",
  method: "BANK_TRANSFER",
  idempotencyKey: null,
  retryCount: 0,
  payoutAccount: {
    razorpayFundAccId: "fa_x",
    accountType: "BANK_ACCOUNT",
    isVerified: true,
    payoutsFrozenAt: null,
  },
  expertProfile: {
    user: { name: "Priya", email: "p@x.com" },
  },
};
