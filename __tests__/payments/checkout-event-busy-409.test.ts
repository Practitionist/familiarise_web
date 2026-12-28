/**
 * @vitest-environment node
 */

// Event-lock contention leaves POST /api/checkout as a 409 with retryAfter, through the real checkout core.

import { expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/payments/checkout/pricing", () => ({
  calculateAmountAndValidate: vi.fn(async function () {
    return {
      amount: 100_000,
      originalAmount: 100_000,
      taxAmount: 0,
      currency: "INR",
      creditsApplied: 0,
    };
  }),
}));
const acquireCheckoutLock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/checkout/locks", () => ({
  getPlanDataForLock: vi.fn(async function () {
    return {};
  }),
  acquireCheckoutLock: (...a: unknown[]) => acquireCheckoutLock(...a),
  releaseCheckoutLock: vi.fn(),
  lockBuyerSeatAtoms: vi.fn(),
}));
vi.mock("../../lib/payments/checkout/commit", () => ({
  commitCheckout: vi.fn(),
}));
import "../fixtures/checkout-route-boundary";
import { NextRequest } from "next/server";
import { POST } from "../../app/api/checkout/route";
import { EventCheckoutBusyError } from "../../utils/appointmentlock";

it("answers event-lock contention 409 EVENT_CHECKOUT_BUSY with retryAfter", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  acquireCheckoutLock.mockRejectedValue(new EventCheckoutBusyError("WEBINAR"));

  const res = await POST(
    new NextRequest("https://x.test/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appointmentType: "WEBINAR",
        eventId: "web-1",
        planId: "plan-1",
        paymentGateway: "RAZORPAY",
        clientIdempotencyKey: "key-1",
      }),
    }),
  );

  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    errorType: "EVENT_CHECKOUT_BUSY",
    retryAfter: 10,
    yourCardWasNotCharged: true,
  });
});

it("answers a same-key double submit with the first attempt's replay, not busy", async () => {
  const { NextResponse } = await import("next/server");
  const { replayByIdempotencyKey } =
    (await import("../../lib/payments/operations/checkout-replay")) as unknown as {
      replayByIdempotencyKey: Mock;
    };
  replayByIdempotencyKey
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(NextResponse.json({ success: true, reused: true }));
  acquireCheckoutLock.mockRejectedValue(new EventCheckoutBusyError("WEBINAR"));

  const res = await POST(
    new NextRequest("https://x.test/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appointmentType: "WEBINAR",
        eventId: "web-1",
        planId: "plan-1",
        paymentGateway: "RAZORPAY",
        clientIdempotencyKey: "key-1",
      }),
    }),
  );

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ success: true, reused: true });
});

it("refuses a checkout without a key and mints none for it", async () => {
  const res = await POST(
    new NextRequest("https://x.test/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appointmentType: "WEBINAR",
        eventId: "web-1",
        planId: "plan-1",
        paymentGateway: "RAZORPAY",
      }),
    }),
  );
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({
    errorType: "IDEMPOTENCY_KEY_REQUIRED",
    yourCardWasNotCharged: true,
  });
});
