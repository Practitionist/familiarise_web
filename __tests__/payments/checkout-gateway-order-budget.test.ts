/**
 * @vitest-environment node
 */

// The checkout's gateway order gets one wait; the stale-customer second
// attempt fits inside it, and running out reads as our own timeout.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_SECRET = "rzp_test_secret";

const ordersCreate = vi.hoisted(() => vi.fn());
vi.mock("razorpay", () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      orders: { create: (...a: unknown[]) => ordersCreate(...a) },
    };
  }),
}));
/** The stale customer pointer's cleanup write. */
const userUpdateMany = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { user: { updateMany: () => userUpdateMany() } },
}));

// The order's circuit breaker loads this lazily; loading it here keeps that load off the faked clock.
import "@/lib/redis";
import { createRazorpayOrder } from "@/lib/payments/core/razorpay";
import { createPaymentIntent } from "@/lib/payments";
import {
  GatewayCallTimeoutError,
  isGatewayCallTimeout,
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
  vi.useFakeTimers();
  ordersCreate.mockReset();
  userUpdateMany.mockReset().mockResolvedValue({ count: 1 });
});
afterEach(() => vi.useRealTimers());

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
  await vi.advanceTimersByTimeAsync(ms);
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

/** The first attempt is refused for a stale customer after `ms`. */
const staleCustomerRefusedAfter = (ms: number) =>
  ordersCreate.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(staleCustomer), ms),
      ),
  );

it("a stale-customer cleanup still writing when the wait ends answers our timeout at 6 s, with no second attempt", async () => {
  staleCustomerRefusedAfter(4_000);
  userUpdateMany.mockReturnValue(new Promise(() => {}));

  const { error, after } = await settledAfter(
    createRazorpayOrder({ ...ORDER, customerId: "cust_stale" }, 6_000),
    20_000,
  );

  expect(after).toBe(6_000);
  expect((error as PaymentError).originalError).toBeInstanceOf(
    GatewayCallTimeoutError,
  );
  expect(ordersCreate).toHaveBeenCalledTimes(1);
});

it("a cleanup that finishes in time leaves the second attempt only what is left of the 6 s", async () => {
  staleCustomerRefusedAfter(4_000).mockReturnValueOnce(new Promise(() => {}));
  userUpdateMany.mockImplementation(
    () =>
      new Promise((resolve) => setTimeout(() => resolve({ count: 1 }), 500)),
  );

  const { error, after } = await settledAfter(
    createRazorpayOrder({ ...ORDER, customerId: "cust_stale" }, 6_000),
    20_000,
  );

  expect(ordersCreate).toHaveBeenCalledTimes(2);
  expect(after).toBe(6_000);
  expect((error as PaymentError).originalError).toBeInstanceOf(
    GatewayCallTimeoutError,
  );
});

it.each([
  ["an order for any money door", () => createRazorpayOrder(ORDER)],
  ["a pay link's order", () => createPaymentIntent(ORDER)],
])(
  "%s that names no wait ends at 6 s too, and its receipt is kept to find the order by",
  async (_what, create) => {
    ordersCreate.mockReturnValue(new Promise(() => {}));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const { error, after } = await settledAfter(create(), 40_000);

    expect(after).toBe(6_000);
    expect(isGatewayCallTimeout(error)).toBe(true);
    const { receipt } = ordersCreate.mock.calls[0][0] as { receipt: string };
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining(receipt),
      expect.anything(),
    );
  },
);
