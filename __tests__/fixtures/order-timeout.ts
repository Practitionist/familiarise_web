/** What `createRazorpayOrder` throws when the gateway did not answer in time, and the answer each money door gives. */
import { expect } from "vitest";
import {
  GatewayCallTimeoutError,
  PaymentError,
} from "../../lib/payments/core/types";

export const orderTimedOut = () =>
  new PaymentError(
    "Failed to create payment order",
    "UNKNOWN_ERROR",
    "RAZORPAY",
    new GatewayCallTimeoutError("orders.create", 6_000),
  );

export async function expectOrderTimeoutAnswer(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBe("5");
  expect(await res.json()).toEqual({
    error:
      "The payment provider didn't answer in time. You have not been charged. Try again in a moment.",
    code: "GATEWAY_TIMEOUT",
    retryAfter: 5,
  });
}
