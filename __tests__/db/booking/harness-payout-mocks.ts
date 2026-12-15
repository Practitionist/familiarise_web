/**
 * The vendor and lock doubles the payout failure, retry and debt suites share: Redis that answers,
 * the cron lease run in place, live payouts on, a RazorpayX balance that always covers the run, and
 * a RazorpayX client whose answers each test sets. A suite installs each with
 * `jest.mock(path, () => jest.requireActual("./harness-payout-mocks").<factory>())`.
 */
import { randomUUID } from "node:crypto";

/** The RazorpayX calls a test answers; `createPayout` answers a fresh payout id by default. */
export const razorpayX = {
  createPayout: jest.fn(),
  fetchPayout: jest.fn(),
  listPayouts: jest.fn(async () => ({ entity: "collection", items: [] })),
};

export function redisOpenMock(): object {
  return {
    ...jest.requireActual("../../../lib/redis"),
    acquireLock: jest.fn(async () => "tok"),
    releaseLock: jest.fn(async () => undefined),
    isMockRedis: jest.fn(() => false),
    checkRedisHealth: jest.fn(async () => true),
  };
}

export function cronLeaseMock(): object {
  return {
    ...jest.requireActual("../../../lib/cron/with-cron-lock"),
    withCronLock: jest.requireActual("../../fixtures/lock-mocks").runWithLease,
  };
}

export function livePayoutsMock(): object {
  return {
    ...jest.requireActual("../../../lib/feature-flags"),
    ENABLE_LIVE_PAYOUTS: true,
  };
}

export function balanceCoversMock(): object {
  return {
    ...jest.requireActual("../../../lib/payments/payouts/balance-preflight"),
    assertPayoutBalance: jest.fn(async () => ({ ok: true })),
  };
}

export function razorpayXMock(): object {
  return {
    ...jest.requireActual("../../../lib/payments/payouts/razorpay-payouts"),
    isRazorpayPayoutsConfigured: () => true,
    resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
    getRazorpayPayoutsService: () => ({
      listPayouts: (...a: unknown[]) => razorpayX.listPayouts(...(a as [])),
      createPayout: (...a: unknown[]) => razorpayX.createPayout(...a),
      fetchPayout: (...a: unknown[]) => razorpayX.fetchPayout(...a),
      determinePayoutMode: () => "IMPS",
      generateIdempotencyKey: (id: string) => `idem_${id}`,
    }),
  };
}

/**
 * The suite's sends record a configured RazorpayX debit account, set before the suite and restored
 * after it; each test starts with cleared doubles and a `createPayout` that answers a fresh id.
 */
export function payoutDoublesForSuite(): void {
  let saved: string | undefined;
  beforeAll(() => {
    saved = process.env.RAZORPAYX_ACCOUNT_NUMBER;
    process.env.RAZORPAYX_ACCOUNT_NUMBER = "2323230011112222";
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.RAZORPAYX_ACCOUNT_NUMBER;
    else process.env.RAZORPAYX_ACCOUNT_NUMBER = saved;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    razorpayX.createPayout.mockImplementation(async () => ({
      id: `pout_${randomUUID()}`,
      status: "processing",
    }));
  });
}
