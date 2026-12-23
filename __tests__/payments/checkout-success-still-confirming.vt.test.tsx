/**
 * QA #1741 case 8 — /checkout/checkout-success exhausted its back-off and
 * rendered "Payment Verification Failed" for a payment that was merely still
 * PENDING (every verify answered 400), the exact state the page's own comment
 * says must never read as a failure. The terminal state for a PENDING poll is
 * the "still confirming" card; the failure card is reserved for an explicit
 * FAILED/EXPIRED answer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.hoisted(() => vi.fn());
// Stable identities: the page's effect lists `router` in its deps, so a fresh
// object per render would restart the poll on every render.
const router = vi.hoisted(() => ({ push }));
const searchParams = vi.hoisted(
  () => new URLSearchParams("payment_intent=order_1"),
);
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => searchParams,
}));
vi.mock("../../app/checkout/CheckoutSkeletons", () => ({
  CheckoutResultSkeleton: () => <div data-testid="skeleton" />,
}));
vi.mock("../../app/checkout/plans/utils", () => ({
  reportPaymentsError: vi.fn(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import CheckoutSuccessPage from "../../app/checkout/checkout-success/page";
import { LATE_CAPTURE_ANSWERS } from "../fixtures/late-capture-status-answers";

let container: HTMLDivElement;
let root: Root;

function verifyAnswer(status: number, body: Record<string, unknown>) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

/** Let the effect's fetch settle, then advance past the next back-off step. */
async function step(ms: number) {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  push.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (global as { fetch?: unknown }).fetch;
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("checkout-success terminal states", () => {
  it("stays on the still-confirming card after nine PENDING 400s, never the failure card", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      verifyAnswer(400, {
        error: "Payment not completed",
        status: "PENDING",
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    // The nine back-off waits; a generous step each so every timer fires.
    for (let i = 0; i < 10; i++) await step(20_000);

    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(
      container.querySelector('[data-testid="checkout-still-confirming"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain("Payment Verification Failed");
    expect(container.textContent).toContain("Retry now");
    expect(push).not.toHaveBeenCalled();
  });

  // The page is reached only after the gateway reported a payment, so no status answer reads as failed.
  it.each(["FAILED", "EXPIRED"])(
    "keeps polling on a %s answer and ends on still confirming, never the failure card",
    async (status) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          verifyAnswer(400, { error: "Payment not completed", status }),
        );
      global.fetch = fetchMock as unknown as typeof fetch;

      await act(async () => {
        root.render(<CheckoutSuccessPage />);
      });
      for (let i = 0; i < 10; i++) await step(20_000);

      expect(fetchMock).toHaveBeenCalledTimes(10);
      expect(
        container.querySelector('[data-testid="checkout-still-confirming"]'),
      ).not.toBeNull();
      expect(container.textContent).not.toMatch(
        /failed|not completed|payment received|we have your payment/i,
      );
      expect(push).not.toHaveBeenCalled();
    },
  );

  // The MENTORSHIP card must not headline "Activated!" over a request the
  // consultant had not approved.
  it("never says Activated for a REQUESTED subscription", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      verifyAnswer(200, {
        appointmentType: "MENTORSHIP",
        status: "SUCCEEDED",
        // #1675 — the dashboard's state names; a paid request is REQUESTED.
        bookingState: "REQUESTED",
        moneyState: "PAID",
      }),
    ) as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    await step(0);

    expect(container.textContent).toContain("awaiting consultant approval");
    expect(container.textContent).not.toContain("Activated");
  });

  // CodeRabbit on #1752 — an instant (wallet/credit) refund is already back;
  // the page must not promise it is "on its way".
  it("says refunded, not on its way, for a REFUNDED money state", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      verifyAnswer(200, {
        appointmentType: "CONSULTATION",
        status: "SUCCEEDED",
        bookingState: "CANCELLED",
        moneyState: "REFUNDED",
      }),
    ) as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    await step(0);

    expect(container.textContent).toContain("refunded in full");
    expect(container.textContent).not.toContain("on its way");
  });

  // #1763 — REFUND_PENDING is terminal even while the pipeline is unsettled;
  // the verify route now answers it, so this must not sit on "confirming".
  it("renders the refund copy for an unsettled REFUND_PENDING answer", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      verifyAnswer(200, {
        appointmentType: "CONSULTATION",
        status: "SUCCEEDED",
        bookingState: "CANCELLED",
        moneyState: "REFUND_PENDING",
      }),
    ) as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    await step(0);

    expect(container.textContent).toContain("refund on its way");
    expect(
      container.querySelector('[data-testid="checkout-still-confirming"]'),
    ).toBeNull();
  });

  // qa-1752 — the session lookup's replica-lag 503 (Retry-After) must be
  // waited out like a 429, never routed to the failure page.
  it("keeps polling on a 503 with Retry-After instead of routing to failure", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        verifyAnswer(503, {
          error: "Session lookup unavailable",
          retryAfter: 1,
        }),
      )
      .mockResolvedValue(
        verifyAnswer(200, {
          appointmentType: "CONSULTATION",
          status: "SUCCEEDED",
          bookingState: "CONFIRMED",
        }),
      ) as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    await step(0);
    await step(1);

    expect(push).not.toHaveBeenCalled();
  });

  // A trial paid from the pay page lands here while its capture is still landing.
  it("waits through a PENDING trial and ends on its confirmed state, never a pay prompt", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        verifyAnswer(400, {
          error: "Payment not completed",
          status: "PENDING",
        }),
      )
      .mockResolvedValue(
        verifyAnswer(200, {
          paymentId: "pay-1",
          appointmentType: "TRIAL",
          status: "SUCCEEDED",
          bookingState: "CONFIRMED",
          moneyState: "PAID",
        }),
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    await step(0);
    expect(container.querySelector('[data-testid="skeleton"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/\bpay\b/i);

    await step(1500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Trial Session Confirmed!");
    expect(container.textContent).toContain("Confirmed");
    expect(container.textContent).not.toContain("Confirming your booking");
    expect(container.textContent).not.toMatch(/awaiting payment|\bpay\b/i);
  });

  // #1586 P1-J32 — a typed 500 is the route failing, not the payment.
  it("keeps the confirming card on a VERIFICATION_FAILED 500", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      verifyAnswer(500, {
        error: "Internal server error",
        errorType: "VERIFICATION_FAILED",
      }),
    ) as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    for (let i = 0; i < 10; i++) await step(20_000);

    expect(push).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="checkout-still-confirming"]'),
    ).not.toBeNull();
  });
  it("an ended session asks the buyer to sign in back to this payment, never the failure page", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        verifyAnswer(401, { code: "UNAUTHORIZED", error: "Unauthorized" }),
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    for (let i = 0; i < 3; i++) await step(20_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Sign in to see this payment");
    expect(container.textContent).not.toMatch(
      /failed|not completed|try again|contact your bank|payment received/i,
    );
    const signIn = container.querySelector<HTMLAnchorElement>(
      'a[href^="/auth/signin"]',
    );
    expect(
      new URL(signIn!.href, "https://x.test").searchParams.get("callbackUrl"),
    ).toBe("/checkout/checkout-success?payment_intent=order_1");
  });

  // The page reads the order's server state, never the browser's word that it paid.
  it("never says a payment was received while the server has no capture", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      verifyAnswer(400, {
        error: "Payment not completed",
        status: "PENDING",
      }),
    ) as unknown as typeof fetch;

    await act(async () => {
      root.render(<CheckoutSuccessPage />);
    });
    for (let i = 0; i < 10; i++) await step(20_000);

    expect(
      container.querySelector('[data-testid="checkout-still-confirming"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toMatch(
      /payment received|we have your payment/i,
    );
  });
  // No status answer sends a buyer the gateway reported paid to the failure page.
  describe("answers that prove nothing about the charge", () => {
    const cutAfterHeaders = {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => {
        throw new TypeError("network error");
      },
    };

    it.each([
      ["a JSON 502", () => verifyAnswer(502, { error: "Bad gateway" })],
      ["a 429", () => verifyAnswer(429, { code: "RATE_LIMITED" })],
      ["a 200 cut after its headers", () => cutAfterHeaders],
      [
        "no answer at all",
        () => {
          throw new TypeError("Failed to fetch");
        },
      ],
    ])(
      "%s keeps polling and ends on still confirming",
      async (_case, answer) => {
        const fetchMock = vi.fn(async () => answer());
        global.fetch = fetchMock as unknown as typeof fetch;

        await act(async () => {
          root.render(<CheckoutSuccessPage />);
        });
        for (let i = 0; i < 10; i++) await step(30_000);

        expect(fetchMock).toHaveBeenCalledTimes(10);
        expect(push).not.toHaveBeenCalled();
        expect(
          container.querySelector('[data-testid="checkout-still-confirming"]'),
        ).not.toBeNull();
        expect(container.textContent).not.toMatch(
          /failed|not completed|payment received|we have your payment/i,
        );
      },
    );

    it.each([
      [403, { error: "Unauthorized access to payment" }],
      [404, { error: "Payment not found" }],
    ])(
      "a %i says the payment cannot be shown here, without claiming or failing it",
      async (status, body) => {
        const fetchMock = vi.fn(async () => verifyAnswer(status, body));
        global.fetch = fetchMock as unknown as typeof fetch;

        await act(async () => {
          root.render(<CheckoutSuccessPage />);
        });
        for (let i = 0; i < 3; i++) await step(30_000);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(push).not.toHaveBeenCalled();
        expect(container.textContent).toContain(
          "We could not show this payment here",
        );
        expect(container.textContent).toContain("Order ID: order_1");
        expect(container.querySelector('a[href="/dashboard"]')).not.toBeNull();
        expect(container.textContent).not.toMatch(
          /failed|not completed|payment received|we have your payment/i,
        );
      },
    );
  });

  it("renders the identical card for a 403 and a 404, so the buyer learns nothing about whose order it is", async () => {
    const cardFor = async (status: number, body: Record<string, unknown>) => {
      global.fetch = vi.fn(async () =>
        verifyAnswer(status, body),
      ) as unknown as typeof fetch;
      await act(async () => {
        root.render(<CheckoutSuccessPage key={status} />);
      });
      await step(0);
      return container.innerHTML;
    };

    const forbidden = await cardFor(403, {
      error: "Unauthorized access to payment",
    });
    const missing = await cardFor(404, { error: "Payment not found" });

    expect(forbidden).toContain("We could not show this payment here");
    expect(missing).toBe(forbidden);
  });

  // Each answer is what the status route returns on Postgres (late-capture-status-answer.db.test.ts).
  describe("a payment that lands after its hold expired", () => {
    const holdExpiredCopy = (paid: string, refund: string) =>
      `${paid} arrived after this checkout had ended, so nothing was booked. ${refund} It usually reaches your account in 5 to 7 working days. You can book again.`;
    const REFUNDING = "We are refunding it in full automatically.";
    const REFUNDED = "We have refunded it in full.";

    it("keeps polling past the expired row until the capture lands, then says the refund is coming", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          verifyAnswer(400, LATE_CAPTURE_ANSWERS.expiredNotCaptured),
        )
        .mockResolvedValue(
          verifyAnswer(200, LATE_CAPTURE_ANSWERS.onBookingRefundPending),
        );
      global.fetch = fetchMock as unknown as typeof fetch;

      await act(async () => {
        root.render(<CheckoutSuccessPage />);
      });
      await step(0);
      expect(container.textContent).not.toMatch(/failed|payment received/i);
      await step(1500);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain(
        holdExpiredCopy("Your payment", REFUNDING),
      );
      expect(container.textContent).toContain(
        "Payment received, refund started",
      );
      expect(container.textContent).toContain("Refund pending");
      expect(container.textContent).not.toMatch(
        /slot was taken|someone else|being confirmed|failed/i,
      );
    });

    it.each([
      [
        "a replaced-order tombstone whose refund is not made yet",
        LATE_CAPTURE_ANSWERS.onTombstoneRefundPending,
        "Your payment",
        "Refund pending",
      ],
      [
        "a booking whose refund the gateway still holds",
        LATE_CAPTURE_ANSWERS.onBookingRefundHeld,
        "Your payment of ₹1,500.00",
        "Refund pending",
      ],
      [
        "a ₹1,200 capture on a ₹1,500 order",
        LATE_CAPTURE_ANSWERS.onBookingPartCaptureHeld,
        "Your payment of ₹1,200.00",
        "Refund pending",
      ],
      [
        "a refund the gateway settled",
        LATE_CAPTURE_ANSWERS.onBookingRefunded,
        "Your payment of ₹1,500.00",
        "Refunded",
      ],
    ])(
      "%s reads the hold-expired card",
      async (_case, answer, paid, statusText) => {
        const fetchMock = vi.fn().mockResolvedValue(verifyAnswer(200, answer));
        global.fetch = fetchMock as unknown as typeof fetch;

        await act(async () => {
          root.render(<CheckoutSuccessPage />);
        });
        await step(0);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain(
          holdExpiredCopy(
            paid,
            statusText === "Refunded" ? REFUNDED : REFUNDING,
          ),
        );
        expect(container.textContent).toContain(statusText);
        expect(container.textContent).not.toMatch(
          /slot was taken|being confirmed|failed/i,
        );
      },
    );
  });
});
