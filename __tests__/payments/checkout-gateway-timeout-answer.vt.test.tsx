/**
 * An edge 504 with an HTML body, or an answer cut after its headers, is an
 * unknown outcome: the buyer is told to look before retrying, and the next
 * press sends the same idempotency key.
 * A key whose attempt already ended is dropped, so the next press starts anew.
 */

import { expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockReportPaymentsError = vi.hoisted(() => vi.fn());
vi.mock("../../app/checkout/plans/utils", async () => ({
  ...(await vi.importActual<typeof import("../../app/checkout/plans/utils")>(
    "../../app/checkout/plans/utils",
  )),
  loadScript: vi.fn(async () => true),
  reportPaymentsError: (...a: unknown[]) => mockReportPaymentsError(...a),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import RazorpayCheckout from "../../app/checkout/components/RazorpayCheckout";
import { createRazorpayCheckoutHandlers } from "../../app/checkout/plans/utils";
import { OUTCOME_UNKNOWN_MESSAGE } from "../../lib/fetch-helpers";
import type { CheckoutInput } from "../../schemas/checkout";

/** What the edge answers when the function has not answered in ~26 s. */
const edgeGatewayTimeout = {
  ok: false,
  status: 504,
  headers: {
    get: (name: string) => (name === "content-type" ? "text/html" : null),
  },
  json: async () => {
    throw new SyntaxError("Unexpected token '<'");
  },
};
const orderMinted = {
  ok: true,
  status: 200,
  headers: { get: () => "application/json" },
  json: async () => ({
    success: true,
    paymentId: "pay-1",
    paymentIntent: { id: "order_1", amount: 150_000, currency: "INR" },
  }),
};

/** A JSON answer whose connection drops after the headers, before the body arrives. */
const cutAfterHeaders = (status: number) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    get: (name: string) =>
      name === "content-type" ? "application/json" : null,
  },
  json: async () => {
    throw new TypeError("network error");
  },
});

it.each([
  ["an edge 504 page", edgeGatewayTimeout],
  // A wallet checkout that committed and started its 200.
  ["a 200 cut after its headers", cutAfterHeaders(200)],
  ["a 409 cut after its headers", cutAfterHeaders(409)],
])(
  "%s reads as still confirming, and the next press reuses the key",
  async (_case, firstAnswer) => {
    Object.assign(window, {
      Razorpay: vi.fn(function () {
        return { on: vi.fn(), open: vi.fn() };
      }),
    });
    process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(firstAnswer)
      .mockResolvedValueOnce(orderMinted);
    global.fetch = fetchMock as unknown as typeof fetch;
    const shown: Array<Record<string, unknown>> = [];
    const handlers = createRazorpayCheckoutHandlers(((t: never) => {
      shown.push(t);
      return { id: "t", dismiss: () => {}, update: () => {} };
    }) as never);
    const checkoutData = {
      appointmentType: "CONSULTATION",
      planId: "plan-1",
      startsAt: "2026-12-10T09:00:00.000Z",
      endsAt: "2026-12-10T10:00:00.000Z",
    } as CheckoutInput;

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <RazorpayCheckout
          checkoutData={checkoutData}
          onPaymentSuccess={handlers.onPaymentSuccess}
          onPaymentError={handlers.onPaymentError}
        />,
      ),
    );
    const press = () =>
      act(async () => container.querySelector("button")?.click());

    await press();

    expect(shown).toEqual([
      {
        title: "Still confirming your payment",
        description: OUTCOME_UNKNOWN_MESSAGE,
      },
    ]);
    expect(mockReportPaymentsError).not.toHaveBeenCalled();

    await press();

    const keys = fetchMock.mock.calls.map(
      ([, init]) =>
        (
          JSON.parse((init as RequestInit).body as string) as {
            clientIdempotencyKey: string;
          }
        ).clientIdempotencyKey,
    );
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    act(() => root.unmount());
  },
);

it("a key whose attempt ended (409 IDEMPOTENT_REPLAY_TERMINAL) is dropped, so the next press starts a new attempt", async () => {
  Object.assign(window, {
    Razorpay: vi.fn(function () {
      return { on: vi.fn(), open: vi.fn() };
    }),
  });
  process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
  const attemptEnded = {
    ok: false,
    status: 409,
    headers: { get: () => "application/json" },
    json: async () => ({
      error:
        "A previous attempt for this checkout already failed. Refresh and try again.",
      errorType: "IDEMPOTENT_REPLAY_TERMINAL",
    }),
  };
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(attemptEnded)
    .mockResolvedValueOnce(orderMinted);
  global.fetch = fetchMock as unknown as typeof fetch;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RazorpayCheckout
        checkoutData={
          {
            appointmentType: "WEBINAR",
            planId: "wplan-1",
            eventId: "evt-1",
          } as CheckoutInput
        }
        onPaymentSuccess={vi.fn()}
        onPaymentError={vi.fn()}
      />,
    ),
  );
  const press = () =>
    act(async () => container.querySelector("button")?.click());

  await press();
  await press();

  const keys = fetchMock.mock.calls.map(
    ([, init]) =>
      (
        JSON.parse((init as RequestInit).body as string) as {
          clientIdempotencyKey: string;
        }
      ).clientIdempotencyKey,
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
  act(() => root.unmount());
});
