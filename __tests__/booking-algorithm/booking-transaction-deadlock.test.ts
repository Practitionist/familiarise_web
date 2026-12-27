/**
 * @vitest-environment node
 */

/**
 * The Read Committed booking transactions (allocation, reschedule, cancel) are
 * replayed once when Postgres aborts them as a deadlock victim, and never on a
 * business error.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockTransaction = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));

import fs from "node:fs";
import path from "node:path";

import { bookingTransaction } from "@/lib/db/booking-transaction";
import {
  RequestBudgetSpentError,
  requestDeadline,
} from "@/lib/api/request-budget";

const deadlock = () => new Error("40P01: deadlock detected");

beforeEach(() => {
  mockTransaction.mockReset();
});
afterEach(() => vi.restoreAllMocks());

/** A request that has only just started: every attempt has its full share. */
const fresh = () => ({ deadline: requestDeadline(), stage: "the write" });
/** Runs the callback as Prisma would, on a transaction client. */
const runsCallback = async (cb: (tx: unknown) => Promise<unknown>) => cb({});

it("replays a deadlock victim once with the same callback", async () => {
  const fn = vi.fn(async () => "committed");
  mockTransaction
    .mockRejectedValueOnce(deadlock())
    .mockImplementationOnce(runsCallback);

  await expect(bookingTransaction(fn, { budget: fresh() })).resolves.toBe(
    "committed",
  );
  expect(mockTransaction).toHaveBeenCalledTimes(2);
  expect(fn).toHaveBeenCalledTimes(1);
});

it("gives up after one replay", async () => {
  mockTransaction.mockRejectedValue(deadlock());
  await expect(
    bookingTransaction(vi.fn(), { budget: fresh() }),
  ).rejects.toThrow(/deadlock/);
  expect(mockTransaction).toHaveBeenCalledTimes(2);
});

it("never replays a business refusal", async () => {
  mockTransaction.mockRejectedValue(
    Object.assign(new Error("not cancellable"), { httpStatus: 409 }),
  );
  await expect(
    bookingTransaction(vi.fn(), { budget: fresh() }),
  ).rejects.toThrow(/not cancellable/);
  expect(mockTransaction).toHaveBeenCalledTimes(1);
});

describe("the before-attempt hook", () => {
  it("runs ahead of every attempt: a deadlock thrown once runs it twice", async () => {
    const order: string[] = [];
    const beforeAttempt = vi.fn(async () => {
      order.push("renew");
    });
    mockTransaction
      .mockImplementationOnce(async () => {
        order.push("attempt");
        throw deadlock();
      })
      .mockImplementationOnce(async () => {
        order.push("attempt");
        return "committed";
      });

    await expect(
      bookingTransaction(vi.fn(), { budget: fresh(), beforeAttempt }),
    ).resolves.toBe("committed");
    expect(beforeAttempt).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["renew", "attempt", "renew", "attempt"]);
    // The hook is the caller's; Prisma gets only the attempt's own limits.
    expect(Object.keys(mockTransaction.mock.calls[1][1]).sort()).toEqual([
      "maxWait",
      "timeout",
    ]);
  });

  it("a hook that throws stops the attempt before a transaction opens", async () => {
    const lost = Object.assign(new Error("lock lost"), { httpStatus: 409 });
    await expect(
      bookingTransaction(vi.fn(), {
        budget: fresh(),
        beforeAttempt: async () => {
          throw lost;
        },
      }),
    ).rejects.toBe(lost);
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});

describe("under a request budget", () => {
  const T0 = Date.UTC(2026, 11, 17, 9);
  const clock = { now: T0 };
  const budget = () => ({
    deadline: requestDeadline(T0),
    stage: "the cancel",
  });
  beforeEach(() => {
    clock.now = T0;
    vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  });

  it("each attempt gets only what is left: a replay at 18.4 s runs 3.1 s, not the first attempt's 15 s", async () => {
    clock.now = T0 + 5_000;
    mockTransaction
      .mockImplementationOnce(async () => {
        clock.now = T0 + 18_400;
        throw deadlock();
      })
      .mockImplementationOnce(runsCallback);
    const fn = vi.fn(async () => "committed");

    await expect(bookingTransaction(fn, { budget: budget() })).resolves.toBe(
      "committed",
    );
    expect(mockTransaction.mock.calls[0][1]).toEqual({
      maxWait: 2_000,
      timeout: 15_000,
    });
    expect(mockTransaction.mock.calls[1][1]).toEqual({
      maxWait: 500,
      timeout: 3_100,
    });
  });

  it("no replay starts with under 3 s left: the door gets the budget's refusal, not a second attempt", async () => {
    mockTransaction.mockImplementationOnce(async () => {
      clock.now = T0 + 19_500;
      throw deadlock();
    });

    await expect(
      bookingTransaction(vi.fn(), { budget: budget() }),
    ).rejects.toBeInstanceOf(RequestBudgetSpentError);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  it("no first attempt starts with under 2 s left", async () => {
    clock.now = T0 + 20_001;
    await expect(
      bookingTransaction(vi.fn(), { budget: budget() }),
    ).rejects.toBeInstanceOf(RequestBudgetSpentError);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("the limits are cut after the renewals, so a slow renewal comes off the run", async () => {
    mockTransaction.mockImplementationOnce(runsCallback);
    await bookingTransaction(async () => "committed", {
      budget: budget(),
      beforeAttempt: async () => {
        clock.now = T0 + 17_000;
      },
    });
    expect(mockTransaction.mock.calls[0][1]).toEqual({
      maxWait: 1_000,
      timeout: 4_000,
    });
  });

  it("an attempt whose connection arrived past the deadline writes nothing", async () => {
    mockTransaction.mockImplementationOnce(
      async (cb: (tx: unknown) => Promise<unknown>) => {
        clock.now = T0 + 22_000;
        return cb({});
      },
    );
    const fn = vi.fn();

    await expect(
      bookingTransaction(fn, { budget: budget() }),
    ).rejects.toBeInstanceOf(RequestBudgetSpentError);
    expect(fn).not.toHaveBeenCalled();
  });
});

it("cancel and reschedule renew their locks before each attempt", () => {
  const read = (rel: string) =>
    fs.readFileSync(path.join(process.cwd(), rel), "utf8");
  expect(
    read("app/api/appointments/[appointmentId]/reschedule/route.ts"),
  ).toMatch(/beforeAttempt: \(\) => renewAppointmentLock\(lock\)/);
  const cancel = read("app/api/appointments/[appointmentId]/cancel/route.ts");
  expect(cancel).toMatch(
    /beforeAttempt: async \(\) => \{\s*await renewEventLock\(\);\s*await renewAppointmentLock\(lock\);\s*\}/,
  );
});

it.each([
  "lib/booking/allocation/modes/auto.ts",
  "lib/booking/allocation/modes/manual.ts",
  "lib/booking/allocation/modes/use-requested.ts",
  "app/api/appointments/[appointmentId]/reschedule/route.ts",
  "app/api/appointments/[appointmentId]/cancel/route.ts",
])("%s writes through bookingTransaction", (rel) => {
  const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
  expect(src).toContain("bookingTransaction(");
  expect(src).not.toMatch(/prisma\.\$transaction\(/);
});
