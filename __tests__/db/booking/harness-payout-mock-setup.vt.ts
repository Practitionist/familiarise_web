/**
 * Registers the payout doubles of `harness-payout-mocks.ts` for every module the importing suite loads
 * after it: Redis that answers, the cron lease run in place, live payouts on, a balance that covers the
 * run, and the RazorpayX client. A suite imports it first; it imports nothing itself.
 */
import { vi } from "vitest";
vi.doMock("../../../lib/redis", async () =>
  (
    await vi.importActual<typeof import("./harness-payout-mocks.vt")>(
      "./harness-payout-mocks.vt",
    )
  ).redisOpenMock(),
);
vi.doMock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-payout-mocks.vt")>(
      "./harness-payout-mocks.vt",
    )
  ).cronLeaseMock(),
);
vi.doMock("../../../lib/feature-flags", async () =>
  (
    await vi.importActual<typeof import("./harness-payout-mocks.vt")>(
      "./harness-payout-mocks.vt",
    )
  ).livePayoutsMock(),
);
vi.doMock("../../../lib/payments/payouts/balance-preflight", async () =>
  (
    await vi.importActual<typeof import("./harness-payout-mocks.vt")>(
      "./harness-payout-mocks.vt",
    )
  ).balanceCoversMock(),
);
vi.doMock("../../../lib/payments/payouts/razorpay-payouts", async () =>
  (
    await vi.importActual<typeof import("./harness-payout-mocks.vt")>(
      "./harness-payout-mocks.vt",
    )
  ).razorpayXMock(),
);

export {};
