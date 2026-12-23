/**
 * @vitest-environment jsdom
 */

/**
 * The Refunds page: Needs action and All for a viewer who may send refunds,
 * the list alone for one who may only read, and the All list's columns.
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
import { render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockSearch = vi.hoisted(() => new URLSearchParams());
let mockSurfaces: "all" | string[] = vi.hoisted(() => "all");
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/dashboard/admin/money/refunds",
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
vi.mock("../../components/dashboard/backoffice/money/RefundDoorDialog", () => ({
  RefundDoorDialog: () => null,
}));

import { RefundsPage } from "../../components/dashboard/shared/RefundsPage";

// jsdom has no media queries; the shortcuts sheet reads one.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const HOUR = 60 * 60 * 1000;

const refund = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  refundId: `rfnd_${id}`,
  amountPaise: 59_000,
  currency: "INR",
  status: "SUCCEEDED",
  reason: "admin refund: duplicate charge",
  paymentGateway: "RAZORPAY",
  createdAt: new Date(Date.now() - 50 * HOUR).toISOString(),
  payment: {
    id: "pay-row-1",
    paymentIntent: "order_1",
    gatewayPaymentId: "pay_1",
    buyer: { id: "user-1", name: "Priya Anderson", email: "p@example.test" },
    booking: null,
  },
  requestedBy: null,
  supportCase: null,
  ...overrides,
});

const originalFetch = global.fetch;
let requests: string[] = [];
function serve(refunds: unknown[], needs: unknown[] = []) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const body = url.includes("/needs-human")
      ? { items: needs }
      : {
          refunds,
          total: refunds.length,
          page: 1,
          limit: 20,
          totalPages: 1,
          stats: { pendingCount: 4, failedCount: 1 },
        };
    return { ok: true, json: async () => body };
  }) as unknown as typeof fetch;
}

function renderPage() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RefundsPage />
    </QueryClientProvider>,
  );
}
const table = () => within(screen.getByRole("table"));
const listRequest = () =>
  requests.find((url) => url.startsWith("/api/admin/refunds?")) ?? "";
const paramsOf = (url: string) =>
  Object.fromEntries(new URL(url, "http://test").searchParams);
function rowOf(id: string) {
  const row = table().getByText(`rfnd_${id}`).closest("tr");
  if (!row) throw new Error(`No row for ${id}`);
  return within(row);
}

beforeEach(() => {
  mockSearch = new URLSearchParams();
  mockSurfaces = "all";
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("tabs", () => {
  it("opens an admin on Needs action, and reads no refund list until All is opened", async () => {
    serve([refund("a")]);
    renderPage();
    expect(
      await screen.findByRole("tab", { name: "Needs action (0)" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "All" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    expect(requests).toEqual(["/api/admin/refunds/needs-human"]);
  });

  it("lists every refund at ?tab=all, with the filters the URL holds", async () => {
    mockSearch = new URLSearchParams(
      "tab=all&status=SUCCEEDED&q=rfnd_a&from=2026-12-09&to=2026-12-09",
    );
    serve([refund("a")]);
    renderPage();
    await screen.findAllByText("rfnd_a");
    expect(screen.getByRole("tab", { name: "All" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(paramsOf(listRequest())).toEqual({
      status: "SUCCEEDED",
      search: "rfnd_a",
      from: "2026-12-09",
      to: "2026-12-09",
      page: "1",
      limit: "20",
    });
  });

  it("gives a viewer who may only read the list alone: no tabs, no refund buttons, no queue read", async () => {
    mockSurfaces = ["refunds.read", "users.read"];
    serve([refund("a")]);
    renderPage();
    await screen.findAllByText("rfnd_a");
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("button", { name: "Issue refund" })).toBeNull();
    expect(requests.some((url) => url.includes("needs-human"))).toBe(false);
  });
});

describe("the All list", () => {
  beforeEach(() => {
    mockSearch = new URLSearchParams("tab=all");
  });

  it("shows when, who, how much, the status, the age of an open refund, the reason, its case and a copyable refund id", async () => {
    serve([
      refund("done"),
      refund("open", {
        status: "PENDING",
        reason: "support refund: session missed",
        requestedBy: { id: "staff-1", name: "Arjun Mehta", email: null },
        supportCase: { id: "case-1", referenceNumber: "FAM-2026-000042" },
      }),
    ]);
    renderPage();
    await screen.findAllByText("rfnd_done");

    const headers = table()
      .getAllByRole("columnheader")
      .map((th) => th.textContent);
    expect(headers.slice(0, 7)).toEqual([
      "When",
      "Payer",
      "Amount",
      "Status",
      "Age",
      "Reason",
      "Refund id",
    ]);

    const open = rowOf("open");
    expect(open.getByText("2 days")).toBeInTheDocument();
    expect(
      open.getByText("support refund: session missed"),
    ).toBeInTheDocument();
    expect(open.getByText("Started by Arjun Mehta")).toBeInTheDocument();
    expect(
      open.getByRole("link", { name: "Case FAM-2026-000042" }),
    ).toHaveAttribute("href", "/dashboard/admin/support/c_case-1");
    expect(
      open.getByRole("button", { name: "Copy refund id" }),
    ).toBeInTheDocument();
    expect(open.getByRole("link", { name: "Open payment" })).toHaveAttribute(
      "href",
      "/dashboard/admin/payments/pay-row-1",
    );
    expect(open.getByRole("link", { name: /Priya Anderson/ })).toHaveAttribute(
      "href",
      "/dashboard/admin/users/user-1",
    );

    // A finished refund has no age, no starter line and no case link.
    const done = rowOf("done");
    expect(done.queryByText(/days?$/)).toBeNull();
    expect(done.queryByText(/Started by/)).toBeNull();
    expect(done.queryByRole("link", { name: /Case/ })).toBeNull();
  });

  it("keeps the Pending and Failed counts as links to their status, and drops Total and Succeeded", async () => {
    serve([refund("a")]);
    renderPage();
    await screen.findAllByText("rfnd_a");
    expect(screen.getByRole("link", { name: /Pending/ })).toHaveAttribute(
      "href",
      "/dashboard/admin/money/refunds?tab=all&status=PENDING",
    );
    expect(screen.getByRole("link", { name: /Failed/ })).toHaveAttribute(
      "href",
      "/dashboard/admin/money/refunds?tab=all&status=FAILED",
    );
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Total");
    expect(text).not.toMatch(/Succeeded\s*\d/);
  });

  it("says the email search is exact, and has no gateway filter or door wording", async () => {
    serve([refund("a")]);
    renderPage();
    await screen.findAllByText("rfnd_a");
    expect(
      screen.getByPlaceholderText(
        "Refund id, payment id, order id or exact email",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/\bdoors?\b/i);
    expect(text).not.toContain("Stripe");
    expect(text).not.toContain("Gateway");
    expect(text).not.toContain("Consultant");
  });
});

it("labels Needs action with the count of the rows it lists", async () => {
  serve(
    [],
    [
      {
        id: "stuck-owed:pay_4",
        message: "Ravi is owed a refund of ₹500.00 that failed 3 times.",
        createdAt: "2026-12-08T00:00:00.000Z",
        paymentId: "pay_4",
        kind: "stuck-owed-refund",
      },
      {
        id: "stuck-owed:pay_5",
        message: "Asha is owed a refund of ₹900.00 that failed 3 times.",
        createdAt: "2026-12-07T00:00:00.000Z",
        paymentId: "pay_5",
        kind: "stuck-owed-refund",
      },
    ],
  );
  renderPage();
  expect(
    await screen.findByRole("tab", { name: "Needs action (2)" }),
  ).toBeInTheDocument();
  await waitFor(() => expect(table().getAllByRole("row")).toHaveLength(3));
});
