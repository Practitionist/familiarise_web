/**
 * @vitest-environment jsdom
 */

/**
 * The Payments page: a table whose filters live in the URL, with refunded and
 * disputed markers, and the Mentorships tab for a viewer who may read them.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = vi.hoisted(() => vi.fn());
let mockSearch = vi.hoisted(() => new URLSearchParams());
let mockSurfaces: "all" | string[] = vi.hoisted(() => "all");
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => "/dashboard/admin/money/payments",
  useSearchParams: () => mockSearch,
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: (surface: string) =>
        mockSurfaces === "all" || mockSurfaces.includes(surface),
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { PaymentsPage } from "../../components/dashboard/shared/PaymentsPage";

// jsdom has no media queries; the shortcuts sheet reads one.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const payment = (overrides: Record<string, unknown> = {}) => ({
  id: "0199a1b2-0000-7000-8000-000000000001",
  amountPaise: 150_050,
  currency: "INR",
  paymentIntent: "order_Q1w2e3r4t5y6u7",
  gatewayPaymentId: "pay_Q1w2e3r4t5y6u7",
  paymentGateway: "RAZORPAY",
  paymentStatus: "SUCCEEDED",
  isMockPayment: false,
  createdAt: "2026-12-09T04:00:00.000Z",
  buyer: { id: "user-1", name: "Priya Anderson", email: "priya@example.test" },
  booking: { id: "appt-1", type: "CONSULTATION", title: "Career coaching" },
  productTitle: null,
  refunded: null,
  disputed: false,
  consumerInvoice: null,
  ...overrides,
});

const originalFetch = global.fetch;
let requests: string[] = [];

function serve(payments: unknown[]) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const body = url.startsWith("/api/admin/subscriptions")
      ? {
          subscriptions: [],
          stats: { activeCount: 0, expiringCount: 0, expiredCount: 0 },
          pagination: { total: 0, limit: 20, offset: 0, hasMore: false },
        }
      : {
          payments,
          total: payments.length,
          page: 1,
          limit: 20,
          totalPages: 1,
        };
    return {
      ok: true,
      json: async () => body,
      headers: { get: () => null },
      blob: async () => new Blob(["csv"]),
    };
  }) as unknown as typeof fetch;
}

function renderPage() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <PaymentsPage />
    </QueryClientProvider>,
  );
}

const table = () => within(screen.getByRole("table"));
const paramsOf = (url: string) =>
  Object.fromEntries(new URL(url, "http://test").searchParams);

beforeEach(() => {
  mockPush.mockReset();
  mockSearch = new URLSearchParams();
  mockSurfaces = "all";
});
afterEach(() => {
  global.fetch = originalFetch;
});

it("sends every filter the URL holds on its first request", async () => {
  mockSearch = new URLSearchParams(
    "status=SUCCEEDED&type=mentorship&q=pay_Q1&from=2026-12-09&to=2026-12-09&page=2",
  );
  serve([payment()]);
  renderPage();
  await waitFor(() => expect(requests.length).toBeGreaterThan(0));
  expect(requests[0].startsWith("/api/admin/payments?")).toBe(true);
  expect(paramsOf(requests[0])).toEqual({
    status: "SUCCEEDED",
    type: "mentorship",
    search: "pay_Q1",
    from: "2026-12-09",
    to: "2026-12-09",
    page: "2",
    limit: "20",
  });
});

it("drops a filter value the list does not know rather than sending it", async () => {
  mockSearch = new URLSearchParams(
    "status=PAID&type=gift&from=2026-02-31&gateway=STRIPE",
  );
  serve([]);
  renderPage();
  await waitFor(() => expect(requests.length).toBeGreaterThan(0));
  expect(paramsOf(requests[0])).toEqual({ page: "1", limit: "20" });
});

it("shows when, who, what, how much, the status, the markers and a copyable payment id", async () => {
  serve([
    payment({ refunded: "PART", disputed: true }),
    payment({
      id: "0199a1b2-0000-7000-8000-000000000002",
      gatewayPaymentId: null,
      paymentIntent: "order_NoCapture1",
      paymentStatus: "PENDING",
      booking: null,
      productTitle: "Interview question bank",
      refunded: "FULL",
    }),
  ]);
  renderPage();
  await screen.findAllByText("Priya Anderson");

  const headers = table()
    .getAllByRole("columnheader")
    .map((th) => th.textContent);
  expect(headers.slice(0, 7)).toEqual([
    "When",
    "Payer",
    "What",
    "Amount",
    "Status",
    "Refunded",
    "Payment id",
  ]);
  expect(table().getByText("Career coaching")).toBeInTheDocument();
  expect(table().getByText("Interview question bank")).toBeInTheDocument();
  expect(table().getAllByText("₹1,500.50")).toHaveLength(2);
  expect(table().getByText("Part refunded")).toBeInTheDocument();
  // The column's heading and the fully refunded row's marker.
  expect(table().getAllByText("Refunded")).toHaveLength(2);
  expect(table().getAllByText("Disputed")).toHaveLength(1);
  // The pay_ id where one exists, else the order id.
  expect(
    table().getByRole("button", { name: "Copy payment id" }),
  ).toBeInTheDocument();
  expect(table().getByText("order_NoCapture1")).toBeInTheDocument();
  expect(
    table().getByRole("button", { name: "Copy order id" }),
  ).toBeInTheDocument();
  // The payer opens their account page; the row opens the payment.
  expect(
    table().getAllByRole("link", { name: /Priya Anderson/ })[0],
  ).toHaveAttribute("href", "/dashboard/admin/users/user-1");
  expect(document.querySelector("a[data-row-link]")?.getAttribute("href")).toBe(
    "/dashboard/admin/payments/0199a1b2-0000-7000-8000-000000000001",
  );
});

it("gives the search the toolbar's free width and a hint short enough to read in it", async () => {
  serve([payment()]);
  renderPage();
  await screen.findAllByText("Priya Anderson");
  const search = screen.getByRole("searchbox", { name: "Search payments" });
  expect(search).toHaveAttribute("placeholder", "Id, exact email or amount");
  // The filters take the row's spare width, so the search grows past its minimum.
  expect(search.closest(".grow")).toHaveClass("min-w-0", "basis-80");
});

it("has no gateway filter, no Stripe option and no subtitle", async () => {
  serve([payment()]);
  renderPage();
  await screen.findAllByText("Priya Anderson");
  const text = document.body.textContent ?? "";
  for (const gone of ["Stripe", "Gateway", "Manage", "Payment Intent"]) {
    expect(text).not.toContain(gone);
  }
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "Payments",
  );
  expect(screen.getByLabelText("From")).toHaveAttribute("type", "date");
  expect(screen.getByLabelText("To")).toHaveAttribute("type", "date");
});

it("exports the filters it lists by, as CSV", async () => {
  mockSearch = new URLSearchParams("status=FAILED&from=2026-12-01");
  serve([payment({ paymentStatus: "FAILED" })]);
  URL.createObjectURL = vi.fn(() => "blob:test");
  URL.revokeObjectURL = vi.fn();
  renderPage();
  await screen.findAllByText("Priya Anderson");
  fireEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
  await waitFor(() =>
    expect(requests.some((url) => url.includes("format=csv"))).toBe(true),
  );
  const exported = requests.find((url) => url.includes("format=csv")) ?? "";
  expect(paramsOf(exported)).toEqual({
    status: "FAILED",
    from: "2026-12-01",
    format: "csv",
  });
});

it("moves through the rows with j and opens one with Enter", async () => {
  serve([payment(), payment({ id: "0199a1b2-0000-7000-8000-000000000002" })]);
  renderPage();
  await screen.findAllByText("Priya Anderson");
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(mockPush).toHaveBeenCalledWith(
    "/dashboard/admin/payments/0199a1b2-0000-7000-8000-000000000002",
  );
});

describe("the Mentorships tab", () => {
  it("shows for a viewer who may read mentorships, and lists them at ?tab=mentorships", async () => {
    mockSearch = new URLSearchParams("tab=mentorships&status=active");
    serve([]);
    renderPage();
    expect(screen.getByRole("tab", { name: "Mentorships" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "Payments" })).toBeInTheDocument();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(requests[0].startsWith("/api/admin/subscriptions?")).toBe(true);
    expect(paramsOf(requests[0])).toEqual({
      status: "active",
      limit: "20",
      offset: "0",
    });
    expect(requests.some((url) => url.startsWith("/api/admin/payments"))).toBe(
      false,
    );
  });

  it("is absent for a viewer who may not, even at its URL", async () => {
    mockSurfaces = ["payments.read", "users.read"];
    mockSearch = new URLSearchParams("tab=mentorships");
    serve([payment()]);
    renderPage();
    await screen.findAllByText("Priya Anderson");
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByText("Mentorships")).toBeNull();
    expect(
      requests.some((url) => url.startsWith("/api/admin/subscriptions")),
    ).toBe(false);
  });
});
