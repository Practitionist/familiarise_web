/**
 * @jest-environment node
 */

// The checkout's gateway order gets one wait; the stale-customer second
// attempt fits inside it, and running out reads as our own timeout.

process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_SECRET = "rzp_test_secret";

const ordersCreate = jest.fn();
jest.mock("razorpay", () =>
  jest.fn().mockImplementation(() => ({
    orders: { create: (...a: unknown[]) => ordersCreate(...a) },
  })),
);
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { user: { updateMany: jest.fn(async () => ({ count: 1 })) } },
}));

import { createRazorpayOrder } from "@/lib/payments/core/razorpay";
import {
  GatewayCallTimeoutError,
  PaymentError,
} from "@/lib/payments/core/types";

const ORDER = {
  amount: 50_000,
  currency: "INR",
  metadata: {},
  paymentGateway: "RAZORPAY" as const,
};
const staleCustomer = Object.assign(new Error("stale"), {
  statusCode: 400,
  error: { description: "The id provided does not exist" },
});

beforeEach(() => {
  jest.useFakeTimers();
  ordersCreate.mockReset();
});
afterEach(() => jest.useRealTimers());

/** Settles `promise` once the fake clock has moved `ms`; returns when it settled. */
async function settledAfter(promise: Promise<unknown>, ms: number) {
  const started = Date.now();
  let settledAt: number | null = null;
  const outcome = promise.then(
    (value): { value: unknown; error?: unknown } => (
      (settledAt = Date.now()),
      { value }
    ),
    (error: unknown): { value?: unknown; error: unknown } => (
      (settledAt = Date.now()),
      { error }
    ),
  );
  await jest.advanceTimersByTimeAsync(ms);
  const result = await outcome;
  return { ...result, after: (settledAt ?? Date.now()) - started };
}

it("a gateway silent for the whole wait answers our own timeout at 6 s", async () => {
  ordersCreate.mockReturnValue(new Promise(() => {}));

  const { error, after } = await settledAfter(
    createRazorpayOrder(ORDER, 6_000),
    10_000,
  );

  expect(after).toBe(6_000);
  expect(error).toBeInstanceOf(PaymentError);
  expect((error as PaymentError).originalError).toBeInstanceOf(
    GatewayCallTimeoutError,
  );
});

it("a stale customer refused at 4 s leaves its second attempt only the 2 s left of the same wait", async () => {
  ordersCreate
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(staleCustomer), 4_000),
        ),
    )
    .mockReturnValueOnce(new Promise(() => {}));

  const { error, after } = await settledAfter(
    createRazorpayOrder({ ...ORDER, customerId: "cust_stale" }, 6_000),
    20_000,
  );

  expect(ordersCreate).toHaveBeenCalledTimes(2);
  expect(ordersCreate.mock.calls[1][0]).not.toHaveProperty("customer_id");
  expect(after).toBe(6_000);
  expect((error as PaymentError).originalError).toBeInstanceOf(
    GatewayCallTimeoutError,
  );
});
