/**
 * #1780 row 1 — with ENABLE_CHECKOUT_EMI off (no provider, or emiEnabled
 * false) the plan checkout opens Razorpay with the EMI block hidden.
 */

import { expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../app/checkout/plans/utils", () => ({
  loadScript: vi.fn(async () => true),
  busyRetryToast: vi.fn(),
  checkoutNeedsGateway: () => true,
  fetchCheckoutWithBusyRetry: (call: () => Promise<unknown>) => call(),
  useCheckoutAttemptKey: () => () => "idem_1",
  reportPaymentsError: vi.fn(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import RazorpayCheckout from "../../app/checkout/components/RazorpayCheckout";
import { CheckoutFlagsProvider } from "../../app/checkout/components/CheckoutFlags";
import type { CheckoutInput } from "../../schemas/checkout";

async function openedOptions(emiEnabled?: boolean) {
  const Razorpay = vi.fn(function () {
    return { on: vi.fn(), open: vi.fn() };
  });
  Object.assign(window, { Razorpay });
  process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
  global.fetch = vi.fn(async function () {
    return {
      ok: true,

      status: 200,

      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        success: true,
        paymentIntent: { id: "order_1", amount: 500000, currency: "INR" },
      }),
    };
  }) as unknown as typeof fetch;

  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (
    <RazorpayCheckout
      checkoutData={{} as CheckoutInput}
      onPaymentSuccess={vi.fn()}
      onPaymentError={vi.fn()}
    />
  );
  await act(async () =>
    root.render(
      emiEnabled === undefined ? (
        button
      ) : (
        <CheckoutFlagsProvider emiEnabled={emiEnabled}>
          {button}
        </CheckoutFlagsProvider>
      ),
    ),
  );
  await act(async () => container.querySelector("button")?.click());
  act(() => root.unmount());
  return (Razorpay.mock.calls as unknown as [Record<string, unknown>][])[0][0];
}

it("hides EMI when the flag is off or the provider is missing", async () => {
  const hidden = {
    display: expect.objectContaining({ hide: [{ method: "emi" }] }),
  };
  expect((await openedOptions()).config).toEqual(hidden);
  expect((await openedOptions(false)).config).toEqual(hidden);
  expect(await openedOptions(true)).not.toHaveProperty("config");
});
