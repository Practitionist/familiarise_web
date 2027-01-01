/**
 * Closing the Razorpay sheet on a fresh checkout offers "Cancel checkout",
 * which releases the hold through DELETE /api/checkout/pending/[paymentId]; a
 * pay-link order (minted elsewhere) is never offered it. A confirmed release or
 * a lapsed-hold refusal ends the attempt, so the next press sends a new key.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("../../app/checkout/plans/utils", async () => ({
  loadScript: vi.fn(async () => true),
  busyRetryToast: vi.fn(),
  checkoutNeedsGateway: () => true,
  fetchCheckoutWithBusyRetry: (call: () => Promise<unknown>) => call(),
  useCheckoutAttemptKey: (
    await vi.importActual<typeof import("../../app/checkout/plans/utils")>(
      "../../app/checkout/plans/utils",
    )
  ).useCheckoutAttemptKey,
  reportPaymentsError: vi.fn(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: { user: { timezone: "Asia/Kolkata" } } }),
}));

import React, { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { render } from "@testing-library/react";
import RazorpayCheckout from "../../app/checkout/components/RazorpayCheckout";
import { checkoutSchema, type CheckoutInput } from "../../schemas/checkout";

type SheetOptions = { modal?: { ondismiss?: () => void } };

async function openAndDismiss(
  props: Partial<React.ComponentProps<typeof RazorpayCheckout>>,
) {
  const Razorpay = vi.fn(function () {
    return { on: vi.fn(), open: vi.fn() };
  });
  Object.assign(window, { Razorpay });
  process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
  const fetchMock = vi.fn(async function (url: string) {
    return {
      ok: true,

      status: 200,

      headers: new Headers({ "content-type": "application/json" }),
      json: async () =>
        url === "/api/checkout"
          ? {
              success: true,
              paymentId: "pay-1",
              paymentIntent: { id: "order_1", amount: 500000, currency: "INR" },
            }
          : {},
    };
  });
  global.fetch = fetchMock as unknown as typeof fetch;

  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RazorpayCheckout
        {...(props as React.ComponentProps<typeof RazorpayCheckout>)}
        onPaymentSuccess={vi.fn()}
        onPaymentError={vi.fn()}
      />,
    ),
  );
  await act(async () => container.querySelector("button")?.click());
  const options = (Razorpay.mock.calls as unknown as [SheetOptions][])[0][0];
  act(() => options.modal?.ondismiss?.());
  act(() => root.unmount());
  const dismissToast = mockToast.mock.calls.at(-1)?.[0] as {
    action?: ReactElement<{ onClick: () => void }>;
    description?: string;
  };
  return { dismissToast, fetchMock };
}

beforeEach(() => {
  mockToast.mockReset();
});

it("offers to cancel a fresh checkout and releases its own payment's hold", async () => {
  const { dismissToast, fetchMock } = await openAndDismiss({
    checkoutData: {} as CheckoutInput,
  });

  expect(dismissToast.action).toBeDefined();
  await act(async () => dismissToast.action?.props.onClick());
  expect(fetchMock).toHaveBeenCalledWith("/api/checkout/pending/pay-1", {
    method: "DELETE",
  });
});

it("tells the buyer when the cancel request itself fails", async () => {
  const { dismissToast, fetchMock } = await openAndDismiss({
    checkoutData: {} as CheckoutInput,
  });
  fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));

  await act(async () => dismissToast.action?.props.onClick());

  expect(mockToast.mock.calls.at(-1)?.[0]).toMatchObject({
    title: "Couldn't cancel the checkout",
    variant: "destructive",
  });
});

it("never offers to cancel a pay-link order minted elsewhere", async () => {
  const { dismissToast } = await openAndDismiss({
    existingOrder: {
      orderId: "order_link",
      paymentId: "pay-link",
      amount: 500000,
      currency: "INR",
    },
  });

  expect(dismissToast.action).toBeUndefined();
});

describe("says how long the booking is held after the window is closed", () => {
  const MIN = 60_000;
  // 15:00 IST.
  const NOW = new Date("2026-12-28T09:30:00Z");
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const said = async (holdExpiresAt: Date | null) =>
    (
      await openAndDismiss({
        existingOrder: {
          orderId: "order_1",
          paymentId: "pay-1",
          amount: 500000,
          currency: "INR",
          holdExpiresAt: holdExpiresAt?.toISOString() ?? null,
        },
      })
    ).dismissToast.description;

  it.each([
    ["minutes", 10 * MIN, /held until 3:10 PM IST\. /],
    ["a day", 24 * 60 * MIN, /held until 29 Dec, 3:00 PM IST\. /],
  ])("a hold of %s names its end", async (_name, ms, text) => {
    expect(await said(new Date(NOW.getTime() + ms))).toMatch(text);
  });

  it("promises no more than a short time when the end is unknown", async () => {
    expect(await said(null)).toMatch(/held for a short time/);
  });
});

it("shows the button busy from the click and ignores a second press while the pre-check runs", async () => {
  let release: (ok: boolean) => void = () => undefined;
  const onBeforeCheckout = vi.fn(
    () => new Promise<boolean>((resolve) => (release = resolve)),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RazorpayCheckout
        checkoutData={{} as CheckoutInput}
        onBeforeCheckout={onBeforeCheckout}
        onPaymentSuccess={vi.fn()}
        onPaymentError={vi.fn()}
      />,
    ),
  );
  const button = container.querySelector("button")!;
  await act(async () => button.click());
  await act(async () => button.click());
  expect(button.textContent).toBe("Processing...");
  expect(onBeforeCheckout).toHaveBeenCalledTimes(1);
  await act(async () => release(false));
  expect(button.textContent).toBe("Pay with Razorpay");
  act(() => root.unmount());
});

it("passes a resumed order's amount and currency to the price-change notice, opening nothing", async () => {
  const Razorpay = vi.fn();
  Object.assign(window, { Razorpay });
  global.fetch = vi.fn(async function () {
    return {
      ok: true,

      status: 200,

      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        success: true,
        reused: true,
        paymentId: "pay-1",
        paymentIntent: { id: "order_1", client_secret: null },
        amount: 117941,
        currency: "INR",
      }),
    };
  }) as unknown as typeof fetch;
  const onPaidWhenFree = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RazorpayCheckout
        checkoutData={{} as CheckoutInput}
        onPaymentSuccess={vi.fn()}
        onPaymentError={vi.fn()}
        onPaidWhenFree={onPaidWhenFree}
        label="Confirm booking"
      />,
    ),
  );
  await act(async () => container.querySelector("button")?.click());
  expect(onPaidWhenFree).toHaveBeenCalledWith({
    amount: 117941,
    currency: "INR",
  });
  expect(Razorpay).not.toHaveBeenCalled();
  act(() => root.unmount());
});

it("hands a refused checkout's whole body to the page, so a typed refusal can carry its figures", async () => {
  const refusal = {
    error: "The price changed because your discount code changed.",
    errorType: "DISCOUNT_PRICE_CHANGED_ERROR",
    code: "DISCOUNT_PRICE_CHANGED",
    newTotalPaise: 200_000,
    currency: "INR",
    discountRemoved: true,
    totalUnchanged: false,
  };
  const answer = {
    ok: false,
    status: 409,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => refusal,
  };
  global.fetch = vi.fn().mockResolvedValue(answer);
  const refused = vi.fn();
  const page = render(
    <RazorpayCheckout
      checkoutData={{} as CheckoutInput}
      onPaymentSuccess={vi.fn()}
      onPaymentError={refused}
    />,
  );

  await act(async () => page.getByRole("button").click());

  expect(refused).toHaveBeenCalledTimes(1);
  expect(refused).toHaveBeenCalledWith({
    description: refusal.error,
    code: "DISCOUNT_PRICE_CHANGED",
    errorType: "DISCOUNT_PRICE_CHANGED_ERROR",
    body: refusal,
  });
  page.unmount();
});

/** A JSON answer the checkout component reads. */
const answer = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => body,
});
const orderMinted = answer(200, {
  success: true,
  paymentId: "pay-1",
  paymentIntent: { id: "order_1", amount: 500000, currency: "INR" },
});
const seatCheckout = {
  appointmentType: "WEBINAR",
  planId: "0196f0a0-0000-7000-8000-000000000001",
  eventId: "0196f0a0-0000-7000-8000-000000000002",
} as CheckoutInput;

/** Two Pay presses on one mount, with `between` run after the first; returns the keys each POST sent. */
async function twoPresses(
  answers: { checkout: unknown[]; cancel?: () => Promise<unknown> },
  between: (dismissToast: {
    action?: ReactElement<{ onClick: () => void }>;
  }) => Promise<void>,
) {
  const Razorpay = vi.fn(function (options: SheetOptions) {
    return {
      on: vi.fn(),
      open: () => options.modal?.ondismiss?.(),
    };
  });
  Object.assign(window, { Razorpay });
  process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
  const checkoutAnswers = [...answers.checkout];
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
    url === "/api/checkout"
      ? checkoutAnswers.shift()
      : (answers.cancel ?? (async () => answer(200, { success: true })))(),
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RazorpayCheckout
        checkoutData={seatCheckout}
        onPaymentSuccess={vi.fn()}
        onPaymentError={vi.fn()}
      />,
    ),
  );
  const press = () =>
    act(async () => container.querySelector("button")?.click());
  await press();
  await between(
    mockToast.mock.calls.at(-1)?.[0] as {
      action?: ReactElement<{ onClick: () => void }>;
    },
  );
  await press();
  act(() => root.unmount());
  // Each sent body is what the checkout route's schema reads.
  return fetchMock.mock.calls
    .filter(([url]) => url === "/api/checkout")
    .map(
      ([, init]) =>
        checkoutSchema.parse(JSON.parse(String(init?.body)))
          .clientIdempotencyKey,
    );
}

const pressCancel = async (dismissToast: {
  action?: ReactElement<{ onClick: () => void }>;
}) => {
  await act(async () => dismissToast.action?.props.onClick());
};

it("a confirmed Cancel checkout ends the attempt, so the next press sends a new key", async () => {
  const keys = await twoPresses(
    { checkout: [orderMinted, orderMinted] },
    pressCancel,
  );

  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeDefined();
  expect(keys[1]).not.toBe(keys[0]);
});

it.each([
  [
    "a refused cancel",
    async () => answer(409, { error: "Payment is no longer pending" }),
  ],
  [
    "a cancel that never answered",
    async () => Promise.reject(new TypeError("Failed to fetch")),
  ],
])(
  "%s keeps the key, so the next press resumes the hold",
  async (_case, cancel) => {
    const keys = await twoPresses(
      { checkout: [orderMinted, orderMinted], cancel },
      pressCancel,
    );

    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  },
);

it("a CHECKOUT_HOLD_EXPIRED refusal ends the attempt, so the next press sends a new key", async () => {
  const holdExpired = answer(409, {
    error:
      "Your reserved time ran out before this payment finished. Wait a few minutes, then press Pay to start a new checkout.",
    errorType: "CHECKOUT_HOLD_EXPIRED",
  });
  const keys = await twoPresses(
    { checkout: [holdExpired, orderMinted] },
    async () => undefined,
  );

  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});
