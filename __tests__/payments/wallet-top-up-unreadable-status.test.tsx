/**
 * After the gateway reports a wallet top-up paid, no status-read failure is a
 * verdict: no answer before the headers, a body cut after them, or a 5xx. The
 * tab keeps polling the same top-up, ends on "Top-up pending", closes the
 * payment dialog and never offers a second initiation.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: {
        name: "Asha Rao",
        email: "asha@example.test",
        phone: "+919800000000",
      },
    },
  }),
}));
vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true }),
}));
vi.mock("@/app/checkout/plans/utils", () => ({
  loadScript: vi.fn(async () => true),
}));

vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true }),
}));

import { WalletTab } from "@/app/dashboard/organization/[orgId]/billing/WalletTab";

const json = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => body,
});
/** A 200 whose connection drops after its headers. */
const cutAfterHeaders = () => ({
  ok: true,
  status: 200,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => {
    throw new TypeError("network error");
  },
});
/** The connection drops before any header arrives. */
const noAnswer = () => {
  throw new TypeError("Failed to fetch");
};
const stillPending = () =>
  json({
    topUp: {
      topUpId: "tu-1",
      gatewayPaymentId: null,
      status: "pending",
      amountPaise: 150_000,
      createdAt: "2026-12-05T10:00:00.000Z",
    },
  });
const serverError = () => ({
  ok: false,
  status: 503,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => ({ error: "Service unavailable" }),
});

/** What each status read of the paid top-up gets, in order; the last repeats. */
let statusAnswers: Array<() => unknown> = [];
let initiations = 0;
let statusReads: string[] = [];

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
  });
  vi.useFakeTimers();
  mockToast.mockClear();
  initiations = 0;
  statusReads = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/wallet/top-ups") && init?.method === "POST") {
      initiations += 1;
      return json({
        topUpId: "tu-1",
        razorpayOrderId: "order_tu1",
        keyId: "rzp_test_key",
        amountPaise: 150_000,
        currency: "INR",
        status: "pending",
        reused: false,
      });
    }
    if (url.endsWith("/verify")) return json({ ok: true });
    if (url.includes("/wallet/top-ups/")) {
      statusReads.push(url);
      const answer =
        statusAnswers[Math.min(statusReads.length, statusAnswers.length) - 1];
      return answer();
    }
    return json({
      billingAccount: {
        id: "ba-1",
        currency: "INR",
        walletBalancePaise: 0,
        minBalancePaise: null,
      },
      ledger: [],
      pendingTopUps: [],
      meta: { total: 0, page: 1, perPage: 20 },
    });
  }) as unknown as typeof fetch;
  Object.assign(window, {
    Razorpay: vi.fn(function (options: { handler: (r: object) => void }) {
      return {
        on: vi.fn(),
        open: () =>
          options.handler({
            razorpay_order_id: "order_tu1",
            razorpay_payment_id: "pay_tu1",
            razorpay_signature: "sig",
          }),
      };
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

it.each([
  ["a 200 cut after its headers, on every poll", [cutAfterHeaders]],
  ["no answer before the headers, on every poll", [noAnswer]],
  ["no answer once, then still pending", [noAnswer, stillPending]],
  ["a 503, on every poll", [serverError]],
])(
  "%s ends on a payment still being confirmed with the dialog closed and no second initiation",
  async (_case, answers) => {
    statusAnswers = answers;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <WalletTab orgId="org-1" />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add money" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    for (let i = 0; i < 25; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }

    expect(statusReads.length).toBeGreaterThan(1);
    expect(
      statusReads.every((url) => url.endsWith("/wallet/top-ups/tu-1")),
    ).toBe(true);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "We have your payment" }),
    );
    expect(screen.queryByLabelText("Amount")).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(initiations).toBe(1);
    expect(document.body.textContent).not.toMatch(
      /network error|failed to fetch|failed|unexpected/i,
    );
  },
);

it("an abort the page caused stops the poll quietly, with no error shown", async () => {
  statusAnswers = [
    () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    },
  ];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <WalletTab orgId="org-1" />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add money" }));
  fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
  }

  expect(statusReads).toHaveLength(1);
  expect(document.body.textContent).not.toMatch(/abort/i);
  expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  expect(initiations).toBe(1);
});
