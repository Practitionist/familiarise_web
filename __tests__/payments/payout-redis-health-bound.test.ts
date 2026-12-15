/**
 * @jest-environment node
 */

/**
 * Every payout entry point asks Redis whether it is healthy before it takes a
 * lock. A ping that never answers is a Redis that is down: the entry point
 * fails closed within the bound instead of hanging the run.
 */

/** A Prisma double whose unstubbed members throw instead of reading undefined. */
function strict<T extends object>(name: string, target: T): T {
  return new Proxy(target, {
    get(obj, key, receiver) {
      if (typeof key !== "symbol" && key !== "then" && !(key in obj)) {
        throw new Error(`${name}.${String(key)} is not stubbed`);
      }
      return Reflect.get(obj, key, receiver);
    },
  });
}

const mockDb = strict("prisma", {});
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default(): unknown {
    return mockDb;
  },
}));
const acquireLock = jest.fn(async () => "tok");
jest.mock("../../lib/redis", () => ({
  acquireLock: () => acquireLock(),
  releaseLock: jest.fn(async () => undefined),
  isMockRedis: () => false,
  // The ping is sent and nothing ever comes back.
  checkRedisHealth: () => new Promise<boolean>(() => {}),
}));
jest.mock("../../lib/feature-flags", () => ({
  ...jest.requireActual("../../lib/feature-flags"),
  ENABLE_LIVE_PAYOUTS: true,
}));

import { CronLockUnavailableError } from "../../lib/cron/with-cron-lock";
import {
  createPayoutBatch,
  processApprovedPayouts,
  processPayoutById,
} from "../../lib/payments/payouts/payout-service";

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

it.each<[string, () => Promise<unknown>]>([
  ["the batch run", () => createPayoutBatch()],
  ["the disbursement run", () => processApprovedPayouts()],
  ["a single payout's send", () => processPayoutById("po_1")],
])(
  "%s fails closed when the Redis ping never answers",
  async (_label, enter) => {
    const settled = enter().then(
      () => "resolved",
      (err: unknown) => err,
    );

    await jest.advanceTimersByTimeAsync(1_500);

    await expect(settled).resolves.toBeInstanceOf(CronLockUnavailableError);
    expect(acquireLock).not.toHaveBeenCalled();
  },
  2_000,
);
