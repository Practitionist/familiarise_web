/**
 * Registers the payout doubles of `harness-payout-mocks.ts` for every module the importing suite loads
 * after it: Redis that answers, the cron lease run in place, live payouts on, a balance that covers the
 * run, and the RazorpayX client. A suite imports it first; it imports nothing itself.
 */
jest.doMock("../../../lib/redis", () =>
  jest.requireActual("./harness-payout-mocks").redisOpenMock(),
);
jest.doMock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-payout-mocks").cronLeaseMock(),
);
jest.doMock("../../../lib/feature-flags", () =>
  jest.requireActual("./harness-payout-mocks").livePayoutsMock(),
);
jest.doMock("../../../lib/payments/payouts/balance-preflight", () =>
  jest.requireActual("./harness-payout-mocks").balanceCoversMock(),
);
jest.doMock("../../../lib/payments/payouts/razorpay-payouts", () =>
  jest.requireActual("./harness-payout-mocks").razorpayXMock(),
);

export {};
