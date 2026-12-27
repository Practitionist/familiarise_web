/**
 * #1775 P-1 — a Razorpay approval "pay-link" is the order id, so every Pay
 * button guarded on `^https?://` and nothing could be paid. The href helper
 * now resolves an order id to our pay page, and the page opens the EXISTING
 * order in the Razorpay sheet without minting a new one through checkout.
 */

import { describe, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../app/checkout/plans/utils", () => ({
  loadScript: vi.fn(async () => true),
  busyRetryToast: vi.fn(),
  checkoutNeedsGateway: vi.fn(),
  fetchCheckoutWithBusyRetry: vi.fn(),
  useCheckoutAttemptKey: () => () => "key",
  reportPaymentsError: vi.fn(),
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

import React, { act } from "react";
import { createRoot } from "react-dom/client";

import RazorpayCheckout from "../../app/checkout/components/RazorpayCheckout";
import { PayExistingOrder } from "../../app/checkout/pay/[paymentId]/PayExistingOrder";
import {
  payLinkHref,
  payPagePath,
  paymentIdFromPayPath,
} from "../../lib/payments/pay-link-href";

describe("payLinkHref", () => {
  it("resolves a Razorpay order id to the pay page and keeps hosted links", () => {
    expect(payLinkHref({ paymentId: "pay_1", checkoutUrl: "order_Nx1" })).toBe(
      "/checkout/pay/pay_1",
    );
    expect(
      payLinkHref({ paymentId: "pay_1", checkoutUrl: "https://rzp.io/l/x" }),
    ).toBe("https://rzp.io/l/x");
    expect(
      payLinkHref({ paymentId: null, checkoutUrl: "order_Nx1" }),
    ).toBeNull();
  });

  it("reads the payment id back out of a pay-page path only", () => {
    expect(paymentIdFromPayPath(payPagePath("pay/1 x"))).toBe("pay/1 x");
    expect(paymentIdFromPayPath("https://rzp.io/l/x")).toBeNull();
    expect(paymentIdFromPayPath("/checkout/pay/pay_1/extra")).toBeNull();
  });
});

describe("RazorpayCheckout existing-order mode", () => {
  it("opens the order it was given and never calls /api/checkout", async () => {
    process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
    const open = vi.fn();
    const Razorpay = vi.fn(function () {
      return { on: vi.fn(), open };
    });
    Object.assign(window, { Razorpay });
    const fetchSpy = vi.fn();
    Object.assign(globalThis, { fetch: fetchSpy });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <RazorpayCheckout
          existingOrder={{
            orderId: "order_Nx1",
            paymentId: "pay_1",
            amount: 118000,
            currency: "INR",
          }}
          onPaymentSuccess={vi.fn()}
          onPaymentError={vi.fn()}
        />,
      );
    });
    await act(async () => {
      container.querySelector("button")!.click();
    });

    expect(Razorpay).toHaveBeenCalledWith(
      expect.objectContaining({ order_id: "order_Nx1", amount: 118000 }),
    );
    expect(open).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    act(() => root.unmount());
  });
});

describe("PayExistingOrder buyer state", () => {
  it("blocks the sheet until a state is chosen, then records it before opening", async () => {
    process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
    const open = vi.fn();
    Object.assign(window, {
      Razorpay: vi.fn(function () {
        return { on: vi.fn(), open };
      }),
    });
    const fetchSpy = vi.fn(async function () {
      return { ok: true };
    });
    Object.assign(globalThis, { fetch: fetchSpy });
    const order = {
      orderId: "order_Nx1",
      paymentId: "pay_1",
      amount: 118000,
      currency: "INR",
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderWith = (billingStateCode: string | null) =>
      act(async () => {
        root.render(
          <PayExistingOrder
            key={billingStateCode ?? "none"}
            order={order}
            description="Booking payment"
            needsBuyerState
            taxContext={{ billingStateCode }}
          />,
        );
      });
    const clickPay = () =>
      act(async () => {
        container
          .querySelector<HTMLButtonElement>("button:not([role=combobox])")!
          .click();
      });

    await renderWith(null);
    await clickPay();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    await renderWith("29");
    await clickPay();
    expect(fetchSpy).toHaveBeenCalledWith("/api/checkout/pending/pay_1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consumerStateCode: "29" }),
    });
    expect(open).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });
});

describe("PayExistingOrder return", () => {
  it("hands the paid order to the confirming step, never straight to the booking", async () => {
    process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
    let handler: ((r: Record<string, string>) => Promise<void>) | undefined;
    Object.assign(window, {
      Razorpay: vi.fn(function (options: { handler: typeof handler }) {
        handler = options.handler;
        return { on: vi.fn(), open: vi.fn() };
      }),
    });
    Object.assign(globalThis, {
      fetch: vi.fn(async function () {
        return { ok: true };
      }),
    });
    mockPush.mockClear();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <PayExistingOrder
          order={{
            orderId: "order_Nx1",
            paymentId: "pay_1",
            amount: 11300,
            currency: "INR",
          }}
          description="Trial session"
          needsBuyerState={false}
          taxContext={{ billingStateCode: "29" }}
        />,
      );
    });
    await act(async () => {
      container.querySelector("button")!.click();
    });
    await act(async () => {
      await handler!({
        razorpay_order_id: "order_Nx1",
        razorpay_payment_id: "pay_rzp_1",
        razorpay_signature: "sig",
      });
    });

    expect(mockPush).toHaveBeenCalledTimes(1);
    const target = new URL(mockPush.mock.calls[0][0], "https://x.test");
    expect(target.pathname).toBe("/checkout/checkout-success");
    expect(target.searchParams.get("payment_intent")).toBe("order_Nx1");
    act(() => root.unmount());
  });
});

describe("PayExistingOrder after a captured payment", () => {
  it.each([500, 429, 401, 409, 400])(
    "a %i from the confirm call still goes to the confirming step, with nothing that reads as failed",
    async (status) => {
      process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID = "rzp_test_key";
      let handler: ((r: Record<string, string>) => Promise<void>) | undefined;
      Object.assign(window, {
        Razorpay: vi.fn(function (options: { handler: typeof handler }) {
          handler = options.handler;
          return { on: vi.fn(), open: vi.fn() };
        }),
      });
      Object.assign(globalThis, {
        fetch: vi.fn(async function () {
          return {
            ok: false,
            status,
            json: async () => ({ error: "refused" }),
          };
        }),
      });
      mockPush.mockClear();
      mockToast.mockClear();

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <PayExistingOrder
            order={{
              orderId: "order_Nx1",
              paymentId: "pay_1",
              amount: 150_000,
              currency: "INR",
            }}
            description="Trial session"
            needsBuyerState={false}
            taxContext={{ billingStateCode: "29" }}
          />,
        );
      });
      await act(async () => {
        container.querySelector("button")!.click();
      });
      await act(async () => {
        await handler!({
          razorpay_order_id: "order_Nx1",
          razorpay_payment_id: "pay_rzp_1",
          razorpay_signature: "sig",
        });
      });

      expect(mockPush).toHaveBeenCalledWith(
        "/checkout/checkout-success?payment_intent=order_Nx1",
      );
      // The browser's word is not a capture: nothing here may say the payment arrived.
      expect(JSON.stringify(mockToast.mock.calls)).not.toMatch(
        /failed|not completed|try again|contact your bank|payment received/i,
      );
      act(() => root.unmount());
    },
  );
});
