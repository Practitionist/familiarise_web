/**
 * A fault is captured once: reporting the same error again, or an error that
 * wraps it as `cause` or `originalError`, answers with the first event id and sends nothing.
 */

import { beforeEach, expect, it, vi } from "vitest";
let next = vi.hoisted(() => 0);
const captureException = vi.hoisted(() =>
  vi.fn((..._args: unknown[]) => `evt-${++next}`),
);
vi.mock("@sentry/core", () => ({
  captureException: (...args: unknown[]) => captureException(...args),
  captureMessage: vi.fn(),
}));

import { reportSentryError } from "../../lib/observability/report";
import { PaymentError } from "../../lib/payments/core/types";

beforeEach(() => {
  captureException.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

it("captures a rethrown fault once and returns its first id", () => {
  const fault = new Error("expired transaction");
  const first = reportSentryError(fault, { subsystem: "payments" });
  expect(reportSentryError(fault, { subsystem: "checkout" })).toBe(first);
  const wrapper = new Error("Failed to record payment information.", {
    cause: fault,
  });
  expect(reportSentryError(wrapper, { subsystem: "checkout" })).toBe(first);
  expect(captureException).toHaveBeenCalledTimes(1);
});

it("returns the gateway event id for the PaymentError that wraps it", () => {
  const gateway = new Error("razorpay 502");
  const first = reportSentryError(gateway, { subsystem: "payments" });
  const wrapped = new PaymentError(
    "Payment gateway temporarily unavailable",
    "GATEWAY_ERROR",
    "RAZORPAY",
    gateway,
  );
  expect(reportSentryError(wrapped, { subsystem: "payments" })).toBe(first);
  expect(captureException).toHaveBeenCalledTimes(1);
});

it("still reports as a fault an error first reported as expected", () => {
  const refusal = new Error("slot taken");
  reportSentryError(refusal, { subsystem: "payments", expected: true });
  const fault = reportSentryError(refusal, { subsystem: "checkout" });
  expect(captureException).toHaveBeenCalledTimes(2);
  expect(reportSentryError(refusal, { subsystem: "api" })).toBe(fault);
});
