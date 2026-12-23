/**
 * @vitest-environment node
 */

// The booking commit ends by the request deadline on every rail: each attempt
// gets what is left, a serialization retry needs 3 s of it, and an attempt
// whose connection arrives past the deadline starts no statement.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const T0 = Date.UTC(2026, 11, 1, 9);
const clock = { now: T0 };

const $transaction = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: (...a: unknown[]) => $transaction(...a) },
}));
/** The callback's first statement; reaching it means the attempt went on to write. */
const lockHostTimeInTx = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("first statement reached");
  }),
);
vi.mock("../../lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: () => lockHostTimeInTx(),
}));

import { Prisma } from "@prisma/client";
import { commitCheckout } from "../../lib/payments/checkout/commit";
import type { CheckoutCommitInput } from "../../lib/payments/checkout/commit/types";
import {
  checkoutDeadline,
  CheckoutDeadlineError,
  seatCommitDeadline,
  type CheckoutDeadline,
} from "../../lib/payments/checkout/request-deadline";

type TxOptions = {
  maxWait?: number;
  timeout?: number;
  isolationLevel?: string;
};

/** A ₹1,500 card commit's input; only what runs before its first statement matters here. */
function cardCommit(deadline: CheckoutDeadline) {
  const input: Partial<CheckoutCommitInput> = {
    validatedData: {
      appointmentType: "CONSULTATION",
    } as CheckoutCommitInput["validatedData"],
    renewOrAbort: async () => {},
    hostTimeEntries: [],
    learnerTimes: [],
    perAttemptTtl: 60_000,
    priced: { amount: 150_000 } as CheckoutCommitInput["priced"],
    deadline,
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
  vi.clearAllMocks();
  clock.now = T0;
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  // The retry helper's backoff spends the request clock instead of real time.
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(global, "setTimeout").mockImplementation(((
    resolve: () => void,
    ms: number,
  ) => {
    clock.now += ms;
    resolve();
    return 0;
  }) as unknown as typeof setTimeout);
});
afterEach(() => vi.restoreAllMocks());

it("an order minted at 11 s commits on what is left of the 22 s", async () => {
  const deadline = checkoutDeadline(T0);
  clock.now = T0 + 11_000;
  connectionWaitOf(10);

  await expect(cardCommit(deadline)).rejects.toThrow("first statement reached");

  expect($transaction.mock.calls[0][1] as TxOptions).toEqual({
    maxWait: 2_000,
    timeout: 9_000,
    isolationLevel: "Serializable",
  });
});

it("a card commit whose connection arrives past the deadline starts no statement", async () => {
  const deadline = checkoutDeadline(T0);
  clock.now = T0 + 18_000;
  connectionWaitOf(4_100);

  await expect(cardCommit(deadline)).rejects.toBeInstanceOf(
    CheckoutDeadlineError,
  );

  expect(lockHostTimeInTx).not.toHaveBeenCalled();
});

it("a write conflict with under 3 s left is not retried", async () => {
  const deadline = checkoutDeadline(T0);
  clock.now = T0 + 18_000;
  $transaction.mockImplementationOnce(async () => {
    clock.now += 1_000;
    throw writeConflict();
  });

  await expect(cardCommit(deadline)).rejects.toBeInstanceOf(
    CheckoutDeadlineError,
  );

  expect($transaction).toHaveBeenCalledTimes(1);
});

it("a write conflict with 3 s left is retried on what remains", async () => {
  const deadline = checkoutDeadline(T0);
  clock.now = T0 + 18_000;
  $transaction
    .mockImplementationOnce(async () => {
      clock.now += 900;
      throw writeConflict();
    })
    .mockImplementationOnce(async (fn: (tx: object) => Promise<unknown>) =>
      fn({}),
    );

  await expect(cardCommit(deadline)).rejects.toThrow("first statement reached");

  expect($transaction).toHaveBeenCalledTimes(2);
  // 18 s + 900 ms of the first attempt + its 50 ms backoff.
  expect($transaction.mock.calls[1][1] as TxOptions).toEqual({
    maxWait: 500,
    timeout: 2_550,
    isolationLevel: "Serializable",
  });
});

it("a ₹999 seat whose first attempt conflicts at 14 s is refused before a retry that would leave its mint no time", async () => {
  // The seat's order is minted after its commit, so the commit ends by 16 s.
  const deadline = seatCommitDeadline(checkoutDeadline(T0));
  clock.now = T0 + 12_000;
  $transaction.mockImplementationOnce(async () => {
    clock.now += 2_000;
    throw writeConflict();
  });

  await expect(cardCommit(deadline)).rejects.toBeInstanceOf(
    CheckoutDeadlineError,
  );

  expect($transaction).toHaveBeenCalledTimes(1);
});
