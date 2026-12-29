/**
 * The vendor and lock doubles the payout failure, retry and debt suites share: Redis that answers,
 * the cron lease run in place, live payouts on, a RazorpayX balance that always covers the run, and
 * a RazorpayX client whose answers each test sets. A suite installs each with
 * `vi.mock(path, async () => (await vi.importActual("./harness-payout-mocks")).<factory>())`.
 */
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";

/** The RazorpayX calls a test answers; `createPayout` answers a fresh payout id by default. */
export const razorpayX = {
  createPayout: vi.fn(),
  fetchPayout: vi.fn(),
  listPayouts: vi.fn(async function () {
    return { entity: "collection", items: [] };
  }),
};

/** The send gate's reads so far, and what runs once right after the `left`-th read from now: the pause before the write it authorises. */
export const sendGate = {
  reads: 0,
  after: null as { left: number; run: () => Promise<void> } | null,
};

/** `lib/payments/payouts/shared-lifecycle` with its real gate counted and paused by {@link sendGate}. */
export async function sendGateMock(): Promise<object> {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/shared-lifecycle")
  >("../../../lib/payments/payouts/shared-lifecycle");
  return {
    ...actual,
    decidePayoutSend: async (
      ...a: Parameters<typeof actual.decidePayoutSend>
    ) => {
      const verdict = await actual.decidePayoutSend(...a);
      sendGate.reads += 1;
      const hook = sendGate.after;
      if (hook && --hook.left === 0) {
        sendGate.after = null;
        await hook.run();
      }
      return verdict;
    },
  };
}

/** Runs once, after a send's staging committed and before its start mark. */
export const sendStart = {
  before: null as null | (() => Promise<unknown>),
};

/** `lib/payments/payouts/payout-controls` with both rails' start marks paused by {@link sendStart}. */
export async function sendStartMock(): Promise<object> {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/payout-controls")
  >("../../../lib/payments/payouts/payout-controls");
  const hooked =
    <A extends unknown[], R>(mark: (...a: A) => Promise<R>) =>
    async (...a: A) => {
      const run = sendStart.before;
      sendStart.before = null;
      await run?.();
      return mark(...a);
    };
  return {
    ...actual,
    markExpertSendStarting: hooked(actual.markExpertSendStarting),
    markOrgSendStarting: hooked(actual.markOrgSendStarting),
  };
}

export async function redisOpenMock(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../../lib/redis")>(
      "../../../lib/redis",
    )),
    acquireLock: vi.fn(async () => "tok"),
    releaseLock: vi.fn(async () => undefined),
    isMockRedis: vi.fn(() => false),
    checkRedisHealth: vi.fn(async () => true),
  };
}

export async function cronLeaseMock(): Promise<object> {
  return {
    ...(await vi.importActual<
      typeof import("../../../lib/cron/with-cron-lock")
    >("../../../lib/cron/with-cron-lock")),
    withCronLock: (
      await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
        "../../fixtures/lock-mocks",
      )
    ).runWithLease,
  };
}

export async function livePayoutsMock(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
      "../../../lib/feature-flags",
    )),
    ENABLE_LIVE_PAYOUTS: true,
  };
}

export async function balanceCoversMock(): Promise<object> {
  return {
    ...(await vi.importActual<
      typeof import("../../../lib/payments/payouts/balance-preflight")
    >("../../../lib/payments/payouts/balance-preflight")),
    assertPayoutBalance: vi.fn(async function () {
      return { ok: true };
    }),
  };
}

export async function razorpayXMock(): Promise<object> {
  return {
    ...(await vi.importActual<
      typeof import("../../../lib/payments/payouts/razorpay-payouts")
    >("../../../lib/payments/payouts/razorpay-payouts")),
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
    vi.clearAllMocks();
    razorpayX.createPayout.mockImplementation(async function () {
      return {
        id: `pout_${randomUUID()}`,
        status: "processing",
      };
    });
  });
}
