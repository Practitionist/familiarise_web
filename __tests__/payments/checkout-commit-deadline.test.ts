/**
 * @jest-environment node
 */

// On a rail with no gateway order, the booking commit re-checks the request
// deadline when its transaction actually starts, after the connection wait.

const T0 = Date.UTC(2026, 11, 1, 9);
const clock = { now: T0 };

const $transaction = jest.fn();
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: (...a: unknown[]) => $transaction(...a) },
}));
/** The callback's first statement; reaching it means the attempt went on to write. */
const lockHostTimeInTx = jest.fn(async () => {
  throw new Error("first statement reached");
});
jest.mock("../../lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: () => lockHostTimeInTx(),
}));

import { Prisma } from "@prisma/client";
import { commitCheckout } from "../../lib/payments/checkout/commit";
import type { CheckoutCommitInput } from "../../lib/payments/checkout/commit/types";
import {
  checkoutDeadline,
  CheckoutDeadlineError,
  CHECKOUT_PRE_COMMIT_DEADLINE_MS,
  commitConnectionWait,
  type CheckoutDeadline,
} from "../../lib/payments/checkout/request-deadline";

type TxOptions = { maxWait?: number; isolationLevel?: string };

/** The ₹1,500 wallet commit's input; only what runs before its first statement matters here. */
function walletCommit(commitDeadline: CheckoutDeadline | null) {
  const input: Partial<CheckoutCommitInput> = {
    validatedData: {
      appointmentType: "CONSULTATION",
    } as CheckoutCommitInput["validatedData"],
    renewOrAbort: async () => {},
    hostTimeEntries: [],
    learnerTimes: [],
    perAttemptTtl: 60_000,
    checkoutTxTimeoutMs: 25_000,
    priced: { amount: 150_000 } as CheckoutCommitInput["priced"],
    commitDeadline,
  };
  return commitCheckout(input as CheckoutCommitInput);
}

/** Each attempt's connection wait spends `waitMs` of the request clock before its callback runs. */
function connectionWaitOf(waitMs: number) {
  $transaction.mockImplementation(
    async (fn: (tx: object) => Promise<unknown>) => {
      clock.now += waitMs;
      return fn({});
    },
  );
}

const writeConflict = () =>
  new Prisma.PrismaClientKnownRequestError("serialization failure", {
    code: "P2034",
    clientVersion: "7.10.1",
  });

beforeEach(() => {
  jest.clearAllMocks();
  clock.now = T0;
  jest.spyOn(Date, "now").mockImplementation(() => clock.now);
});
afterEach(() => jest.restoreAllMocks());

it("a renewal at 15.9 s whose connection arrives at 17.1 s starts no statement and answers the deadline", async () => {
  const deadline = checkoutDeadline(T0);
  clock.now = T0 + 15_900;
  connectionWaitOf(1_200);

  await expect(walletCommit(deadline)).rejects.toBeInstanceOf(
    CheckoutDeadlineError,
  );

  expect(lockHostTimeInTx).not.toHaveBeenCalled();
  const options = $transaction.mock.calls[0][1] as TxOptions;
  expect(options).toMatchObject({
    maxWait: 50,
    isolationLevel: "Serializable",
  });
});

it("a retried attempt whose connection arrives past the deadline starts no statement", async () => {
  const deadline = checkoutDeadline(T0);
  clock.now = T0 + 15_000;
  $transaction
    .mockImplementationOnce(async () => {
      clock.now += 500;
      throw writeConflict();
    })
    .mockImplementationOnce(async (fn: (tx: object) => Promise<unknown>) => {
      clock.now += 1_000;
      return fn({});
    });

  await expect(walletCommit(deadline)).rejects.toBeInstanceOf(
    CheckoutDeadlineError,
  );

  expect($transaction).toHaveBeenCalledTimes(2);
  expect(lockHostTimeInTx).not.toHaveBeenCalled();
});

it("a minted gateway order still commits after the deadline, on Prisma's own wait", async () => {
  clock.now = T0 + 15_900;
  connectionWaitOf(1_200);

  await expect(walletCommit(null)).rejects.toThrow("first statement reached");

  expect(lockHostTimeInTx).toHaveBeenCalledTimes(1);
  expect(($transaction.mock.calls[0][1] as TxOptions).maxWait).toBeUndefined();
});

it.each([
  [10_000, 2_000],
  [4_000, 2_000],
  [3_000, 1_500],
  [1, 1],
  [-500, 1],
])(
  "with %i ms left the commit waits at most %i ms for a connection",
  (left, maxWait) => {
    const deadline = checkoutDeadline(
      clock.now + left - CHECKOUT_PRE_COMMIT_DEADLINE_MS,
    );
    expect(commitConnectionWait(deadline)).toBe(maxWait);
  },
);
