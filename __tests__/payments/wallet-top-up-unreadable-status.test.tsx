/**
 * After the gateway reports a wallet top-up paid, a status read whose body is
 * cut is not an answer: the tab keeps waiting and ends on "Top-up pending",
 * never an error under the form.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";

const mockToast = jest.fn();
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/auth-client", () => ({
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
jest.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true }),
}));
jest.mock("@/app/checkout/plans/utils", () => ({
  loadScript: jest.fn(async () => true),
}));

import { WalletTab } from "@/app/dashboard/organization/[orgId]/billing/WalletTab";

const json = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => body,
});
/** A 200 whose connection drops after its headers. */
const cutAfterHeaders = {
  ok: true,
  status: 200,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => {
    throw new TypeError("network error");
  },
};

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
  jest.useFakeTimers();
  mockToast.mockClear();
  global.fetch = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/wallet/top-ups") && init?.method === "POST") {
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
      if (url.includes("/wallet/top-ups/tu-1")) return cutAfterHeaders;
      return json({
        billingAccount: {
          id: "ba-1",
          currency: "INR",
          walletBalance: 0,
          minBalancePaise: null,
        },
        ledger: [],
        pendingTopUps: [],
        meta: { total: 0, page: 1, perPage: 20 },
      });
    },
  ) as unknown as typeof fetch;
  Object.assign(window, {
    Razorpay: jest.fn((options: { handler: (r: object) => void }) => ({
      on: jest.fn(),
      open: () =>
        options.handler({
          razorpay_order_id: "order_tu1",
          razorpay_payment_id: "pay_tu1",
          razorpay_signature: "sig",
        }),
    })),
  });
});

afterEach(() => {
  jest.useRealTimers();
});

it("a cut status read after a paid top-up ends on Top-up pending, with no error shown", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <WalletTab orgId="org-1" />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /Top up/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
  for (let i = 0; i < 25; i++) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
  }

  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Top-up pending" }),
  );
  expect(document.body.textContent).not.toMatch(
    /network error|failed|unexpected/i,
  );
});
