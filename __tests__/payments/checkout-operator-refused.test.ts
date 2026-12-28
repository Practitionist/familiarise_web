/**
 * @vitest-environment node
 */

// A back-office account never buys: POST /api/checkout refuses it before the
// body is read, a price is worked out or anything is held.

import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
const handleCheckout = vi.hoisted(() =>
  vi.fn(async () => ({ success: true, skipPayment: true })),
);
vi.mock("../../lib/payments/checkout", () => ({
  handleCheckout: () => handleCheckout(),
}));
import "../fixtures/checkout-route-boundary";
import { NextRequest } from "next/server";
import { POST } from "../../app/api/checkout/route";
import { requireApiAuth } from "../../lib/auth-helpers";
import { replayByIdempotencyKey } from "../../lib/payments/operations/checkout-replay";
import { getErrorToast } from "../../lib/errors/mapping/payment-error-toast-map";

const buyAs = (role: string) => {
  vi.mocked(requireApiAuth, { partial: true, deep: true }).mockResolvedValue({
    session: { user: { id: "u-1", role } },
  } as Awaited<ReturnType<typeof requireApiAuth>>);
  return POST(
    new NextRequest("https://x.test/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appointmentType: "WEBINAR",
        eventId: "web-1",
        planId: "plan-1",
        paymentGateway: "RAZORPAY",
        clientIdempotencyKey: "key-operator",
      }),
    }),
  );
};

beforeEach(() => vi.clearAllMocks());

it.each(["STAFF", "ADMIN"])("refuses a %s account, uncharged", async (role) => {
  const res = await buyAs(role);

  expect(res.status).toBe(403);
  const body = await res.json();
  expect(body).toMatchObject({
    code: "PERSONAL_ACCOUNT_REQUIRED",
    yourCardWasNotCharged: true,
  });
  // The buyer reads what happened and what to do next.
  expect(getErrorToast(body.errorType, body.error, body.code).description).toBe(
    "Back-office accounts can't book. Sign in with a personal account to book. You have not been charged.",
  );
  expect(replayByIdempotencyKey).not.toHaveBeenCalled();
  expect(handleCheckout).not.toHaveBeenCalled();
});

it("lets a personal account through", async () => {
  expect((await buyAs("USER")).status).toBe(200);
  expect(handleCheckout).toHaveBeenCalledTimes(1);
});
