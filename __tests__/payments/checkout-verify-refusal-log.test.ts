/**
 * @vitest-environment node
 */

// The buyer reads one card for a 403 and a 404; staff tell them apart by one log line per refusal.

import {
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: { id: "user-signed-in", email: "buyer@example.test" } },
    };
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  checkoutLimiter: { limit: vi.fn() },
}));
vi.mock("../../app/api/webhooks/razorpay-dispatch", () => ({
  routeCapturedPayment: vi.fn(),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  getRazorpayClient: () => null,
  withRazorpaySdkTimeout: vi.fn(),
}));
const paymentFindUnique = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findUnique: (...a: unknown[]) => paymentFindUnique(...a) },
  },
}));
const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", async () => ({
  ...(await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs")),
  captureException: (...a: unknown[]) => captureException(...a),
}));

import { NextRequest } from "next/server";
import { GET } from "../../app/api/checkout/verify/route";

const poll = () =>
  GET(
    new NextRequest(
      "http://localhost/api/checkout/verify?payment_intent=order_ABC&sync=true",
    ),
  );

/** The structured refusal lines the route printed. */
function refusalLines(warn: MockInstance): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map(([line]) => {
      try {
        return JSON.parse(String(line)) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter(
      (line): line is Record<string, unknown> =>
        line?.event === "checkout.verify.refused",
    );
}

let warn: MockInstance;
beforeEach(() => {
  paymentFindUnique.mockReset();
  captureException.mockClear();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

it("logs a 404 as an order that does not exist, with the order and the signed-in user", async () => {
  paymentFindUnique.mockResolvedValue(null);

  expect((await poll()).status).toBe(404);

  expect(refusalLines(warn)).toEqual([
    {
      event: "checkout.verify.refused",
      reason: "ORDER_NOT_FOUND",
      orderId: "order_ABC",
      userId: "user-signed-in",
    },
  ]);
  expect(captureException).not.toHaveBeenCalled();
});

it("logs a 403 as another account's order, with ids only", async () => {
  paymentFindUnique.mockResolvedValue({
    id: "pay-1",
    userId: "user-owner",
    paymentIntent: "order_ABC",
    paymentStatus: "SUCCEEDED",
    appointment: null,
  });

  expect((await poll()).status).toBe(403);

  expect(refusalLines(warn)).toEqual([
    {
      event: "checkout.verify.refused",
      reason: "ORDER_OF_ANOTHER_ACCOUNT",
      orderId: "order_ABC",
      paymentId: "pay-1",
      userId: "user-signed-in",
    },
  ]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("buyer@example.test");
  expect(captureException).not.toHaveBeenCalled();
});
