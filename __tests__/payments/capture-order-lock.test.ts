/**
 * @vitest-environment node
 */

/**
 * Doors confirming one capture take turns on the order: the capture
 * transaction takes the order's advisory lock under a 4 s lock timeout, then
 * puts the prior timeout back. Only a timeout on that lock is the door's
 * "another door is confirming" error, and it is handed back, not retried.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
import "../fixtures/held-times-free";
vi.mock("@sentry/nextjs", () => ({
  logger: undefined,
  metrics: undefined,
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));

const txExecuteRaw = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => 1));
const txQueryRaw = vi.hoisted(() => vi.fn());
const txPaymentFindUnique = vi.hoisted(() => vi.fn());
const transaction = vi.hoisted(() =>
  vi.fn(async (fn: (tx: unknown) => unknown) =>
    fn({
      $executeRaw: txExecuteRaw,
      $queryRaw: txQueryRaw,
      payment: { findUnique: txPaymentFindUnique },
    }),
  ),
);
const pendingRow = vi.hoisted(() => ({
  id: "pay_lock",
  paymentIntent: "order_lock",
  amountPaise: 10_000,
  paymentStatus: "PENDING",
  gatewayPaymentId: null,
  userId: "u1",
  appointmentId: null,
  appointment: null,
  user: { email: "buyer@example.com", name: "Buyer", learnerProfile: {} },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: unknown) => unknown) => transaction(fn),
    payment: { findUnique: async () => pendingRow },
  },
}));

vi.mock("../../lib/payments/payouts", () => ({
  planEarningsForPayment: undefined,
  createEarningsFromPayment: vi.fn(),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  refundPayment: vi.fn(),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("../../lib/email", () => ({}));
vi.mock("../../lib/novu", () => ({}));
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn(),
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { info: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemError: vi.fn(),
  recordSystemErrorSafe: vi.fn(),
}));
vi.mock("../../schemas/webhooks/metadata", () => ({
  normalizeLegacySlotKeys: (m: unknown) => m,
  validateWebhookMetadata: vi.fn(),
}));

import * as Sentry from "@sentry/nextjs";
import { handlePaymentSuccess } from "../../lib/payments/webhooks/handlers";
import { CaptureLockBusyError } from "../../lib/payments/webhooks/capture-lock";
import { isLockTimeout } from "../../lib/db/pg-errors";
import {
  expectCaptureLockFirst,
  priorLockTimeout,
  rawCall,
} from "../fixtures/capture-order-lock";

const pgError = (code: string, message: string) =>
  Object.assign(new Error(message), {
    name: "DriverAdapterError",
    cause: { kind: "postgres", code, originalCode: code, message },
  });

beforeEach(() => {
  vi.clearAllMocks();
  txExecuteRaw.mockResolvedValue(1);
  txQueryRaw.mockImplementation(priorLockTimeout);
  txPaymentFindUnique.mockResolvedValue(pendingRow);
});

it("takes the order's lock under the timeout and puts the prior timeout back before reading the payment", async () => {
  // No gateway amount: Phase 1 reads the payment and stays PENDING.
  await expect(handlePaymentSuccess("order_lock", {})).resolves.toBeNull();

  expect(rawCall(txQueryRaw.mock.calls[0]).sql).toContain(
    "current_setting('lock_timeout')",
  );
  expect(txQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(
    txExecuteRaw.mock.invocationCallOrder[0],
  );
  expectCaptureLockFirst(txExecuteRaw, "order_lock");
  expect(txExecuteRaw.mock.invocationCallOrder[2]).toBeLessThan(
    txPaymentFindUnique.mock.invocationCallOrder[0],
  );
});

it("hands a timeout on the order's lock back to the door as CaptureLockBusyError, without a serializable retry", async () => {
  const timeout = pgError("55P03", "canceling statement due to lock timeout");
  txExecuteRaw.mockResolvedValueOnce(1).mockRejectedValueOnce(timeout);

  const failure = await handlePaymentSuccess("order_lock", {}, 10_000).catch(
    (err: unknown) => err,
  );

  expect(failure).toBeInstanceOf(CaptureLockBusyError);
  expect((failure as CaptureLockBusyError).cause).toBe(timeout);
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(txPaymentFindUnique).not.toHaveBeenCalled();
});

it("leaves a lock timeout from a later statement as the database error, not CaptureLockBusyError", async () => {
  const timeout = pgError("55P03", "canceling statement due to lock timeout");
  txPaymentFindUnique.mockRejectedValueOnce(timeout);

  const failure = await handlePaymentSuccess("order_lock", {}, 10_000).catch(
    (err: unknown) => err,
  );

  expect(failure).toBe(timeout);
  expect(failure).not.toBeInstanceOf(CaptureLockBusyError);
  expect(isLockTimeout(failure)).toBe(true);
});

it("re-takes the order's lock under the same rule when a write conflict replays the transaction", async () => {
  txExecuteRaw
    .mockResolvedValueOnce(1)
    .mockRejectedValueOnce(pgError("40001", "could not serialize access"));

  await handlePaymentSuccess("order_lock", {});

  expect(transaction).toHaveBeenCalledTimes(2);
  expect(txQueryRaw).toHaveBeenCalledTimes(2);
  // The failed attempt stopped at its lock; the replay sets the timeout, locks and restores.
  const statements = txExecuteRaw.mock.calls.map(rawCall);
  expect(statements).toHaveLength(5);
  expectCaptureLockFirst(
    { mock: { calls: txExecuteRaw.mock.calls.slice(2) } } as Mock,
    "order_lock",
  );
  expect(statements.slice(0, 2)).toEqual(statements.slice(2, 4));
});

it("throws an unkeyed capture on an order no row names to its door, with no Sentry event of its own", async () => {
  txPaymentFindUnique.mockResolvedValue(null);

  await expect(
    handlePaymentSuccess("order_lock", {}, 10_000, undefined, {
      currency: "INR",
    }),
  ).rejects.toThrow("Payment record not found for intent: order_lock");

  // The door pages it, once per event and failure kind.
  expect(Sentry.captureException).not.toHaveBeenCalled();
  expect(Sentry.captureMessage).not.toHaveBeenCalled();
});
