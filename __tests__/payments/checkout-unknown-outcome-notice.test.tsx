/**
 * An unknown checkout outcome reaches its handlers as a typed fact and reads
 * "still confirming": never "Payment Failed", "try again" or "contact your
 * bank". A real gateway decline still reads as a failure. The per-plan shells
 * are pinned in checkout-shell-smoke.test.tsx.
 */

import { beforeEach, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../app/checkout/plans/utils", async () => ({
  ...(await vi.importActual<typeof import("../../app/checkout/plans/utils")>(
    "../../app/checkout/plans/utils",
  )),
  loadScript: vi.fn(async () => true),
  reportPaymentsError: vi.fn(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import RazorpayCheckout from "../../app/checkout/components/RazorpayCheckout";
import {
  createHandleApiError,
  createRazorpayCheckoutHandlers,
  handleUnifiedCheckout,
  type CheckoutPaymentError,
} from "../../app/checkout/plans/utils";
import { OUTCOME_UNKNOWN_MESSAGE } from "../../lib/fetch-helpers";
import type { CheckoutInput } from "../../schemas/checkout";

type Shown = {
  title?: unknown;
  description?: unknown;
  variant?: unknown;
  action?: unknown;
};
const shown: Shown[] = [];
const toast = ((t: Shown) => {
  shown.push(t);
  return { id: "t", dismiss: () => {}, update: () => {} };
}) as never;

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
const checkoutData = {
  appointmentType: "MENTORSHIP",
  planId: "plan-1",
} as CheckoutInput;

/** Presses Pay once and returns what the component handed `onPaymentError`. */
async function pressPay(
  responses: unknown[],
  gatewayFailure?: CheckoutPaymentError,
): Promise<CheckoutPaymentError> {
  const fetchMock = vi.fn();
  for (const r of responses) fetchMock.mockResolvedValueOnce(r);
  global.fetch = fetchMock as unknown as typeof fetch;
  process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
  Object.assign(window, {
    Razorpay: vi.fn(function () {
      return {
        on: (event: string, handler: (r: { error: unknown }) => void) => {
          if (event === "payment.failed" && gatewayFailure)
            handler({ error: gatewayFailure });
        },
        open: vi.fn(),
      };
    }),
  });
  const onPaymentError = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RazorpayCheckout
        checkoutData={checkoutData}
        onPaymentSuccess={vi.fn()}
        onPaymentError={onPaymentError}
      />,
    ),
  );
  await act(async () => container.querySelector("button")?.click());
  act(() => root.unmount());
  expect(onPaymentError).toHaveBeenCalledTimes(1);
  return onPaymentError.mock.calls[0][0];
}

function expectStillConfirming(notice: Shown) {
  expect(notice.title).toBe("Still confirming your payment");
  expect(notice.description).toBe(OUTCOME_UNKNOWN_MESSAGE);
  expect(notice.variant).not.toBe("destructive");
  expect(notice.action).toBeUndefined();
  expect(JSON.stringify(notice)).not.toMatch(
    /failed|try again|contact your bank/i,
  );
}

beforeEach(() => {
  shown.length = 0;
});

it("class, webinar and mentorship checkouts read an edge 504 as still confirming", async () => {
  const error = await pressPay([edgeGatewayTimeout]);
  expect(error.outcome).toBe("unknown");
  createRazorpayCheckoutHandlers(toast).onPaymentError(error);
  expect(shown).toHaveLength(1);
  expectStillConfirming(shown[0]);
});

it("no answer at all on the first checkout call reads as still confirming, and the next press reuses the key", async () => {
  const fetchMock = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(orderMinted);
  global.fetch = fetchMock as unknown as typeof fetch;
  process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
  Object.assign(window, {
    Razorpay: vi.fn(function () {
      return { on: vi.fn(), open: vi.fn() };
    }),
  });
  const handlers = createRazorpayCheckoutHandlers(toast);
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
  expect(shown).toHaveLength(1);
  expectStillConfirming(shown[0]);

  await press();
  act(() => root.unmount());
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
});

it("an abort the page itself caused shows nothing", async () => {
  global.fetch = vi
    .fn()
    .mockRejectedValueOnce(
      new DOMException("The operation was aborted.", "AbortError"),
    ) as unknown as typeof fetch;
  const onPaymentError = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RazorpayCheckout
        checkoutData={checkoutData}
        onPaymentSuccess={vi.fn()}
        onPaymentError={onPaymentError}
      />,
    ),
  );
  await act(async () => container.querySelector("button")?.click());
  act(() => root.unmount());
  expect(onPaymentError).not.toHaveBeenCalled();
});

it("a price change is the route's answer, never an unknown outcome", async () => {
  const error = await pressPay([
    {
      ok: false,
      status: 409,
      headers: { get: () => "application/json" },
      json: async () => ({
        error: "The price changed.",
        errorType: "DISCOUNT_ERROR",
        code: "DISCOUNT_PRICE_CHANGED",
        newTotalPaise: 117_941,
        currency: "INR",
        discountRemoved: true,
        totalUnchanged: false,
      }),
    },
  ]);
  expect(error.outcome).toBeUndefined();
  expect(error.body).toMatchObject({ code: "DISCOUNT_PRICE_CHANGED" });
});

it("the mock-pay checkout reads an edge 504 as still confirming", async () => {
  global.fetch = vi
    .fn()
    .mockResolvedValueOnce(edgeGatewayTimeout) as unknown as typeof fetch;
  await handleUnifiedCheckout(
    checkoutData,
    "RAZORPAY",
    createHandleApiError(toast, null),
    vi.fn(),
    true,
    "key-mock-1",
  );
  const [, sent] = vi.mocked(global.fetch).mock.calls[0];
  expect(JSON.parse(String(sent?.body))).toMatchObject({
    clientIdempotencyKey: "key-mock-1",
  });
  expect(shown).toHaveLength(1);
  expectStillConfirming(shown[0]);
});

it("a real gateway decline still says the payment didn't go through", async () => {
  const error = await pressPay([orderMinted], {
    code: "BAD_REQUEST_ERROR",
    description: "Your payment was declined by the bank.",
    reason: "payment_failed",
  });
  createRazorpayCheckoutHandlers(toast).onPaymentError(error);
  expect(shown[0]).toMatchObject({
    title: "Your payment didn't go through",
    description: expect.stringContaining("didn't complete this payment"),
    variant: "destructive",
  });
});

it.each([
  [500, { verified: false, error: "Verification failed" }],
  [429, { error: "Too many requests", code: "RATE_LIMITED" }],
  [401, { code: "UNAUTHORIZED", error: "Unauthorized" }],
  [400, { verified: false, error: "Invalid payment signature" }],
])(
  "a %i from the confirm call after the gateway's success goes to the confirming page, never an error",
  async (status, body) => {
    const captured = {
      razorpay_order_id: "order_1",
      razorpay_payment_id: "pay_1",
      razorpay_signature: "a".repeat(64),
    };
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(orderMinted)
      .mockResolvedValueOnce({
        ok: false,
        status,
        headers: { get: () => "application/json" },
        json: async () => body,
      }) as unknown as typeof fetch;
    process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
    let gatewaySucceeded: (
      r: typeof captured,
    ) => Promise<void> = async () => {};
    Object.assign(window, {
      Razorpay: vi.fn(function (options: { handler: typeof gatewaySucceeded }) {
        gatewaySucceeded = options.handler;
        return { on: vi.fn(), open: vi.fn() };
      }),
    });
    const navigate = vi.fn();
    const handlers = createRazorpayCheckoutHandlers(toast, navigate);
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
    await act(async () => container.querySelector("button")?.click());
    await act(async () => gatewaySucceeded(captured));
    act(() => root.unmount());

    expect(shown).toEqual([]);
    expect(navigate).toHaveBeenCalledWith(
      "/checkout/checkout-success?payment_intent=order_1",
    );
  },
);
