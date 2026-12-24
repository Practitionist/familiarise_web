/**
 * @vitest-environment jsdom
 */

/**
 * The Disputes list: the open set by default, five states, days left to
 * respond, and one summary line in place of the alert and the tiles.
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
let mockCanManage = vi.hoisted(() => true);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => "/dashboard/admin/money/disputes",
  useSearchParams: () => mockSearch,
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: (surface: string) =>
        surface === "disputes.manage" ? mockCanManage : true,
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { DisputesPage } from "../../components/dashboard/shared/DisputesPage";

// jsdom has no media queries; the shortcuts sheet reads one.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) =>
  new Date(Date.now() + days * DAY).toISOString();

const dispute = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  disputeId: `disp_${id}`,
  amountPaise: 150_000,
  currency: "INR",
  status: "NEEDS_RESPONSE",
  reason: "fraudulent",
  paymentGateway: "RAZORPAY",
  dueAt: null,
  createdAt: "2026-11-01T04:00:00.000Z",
  payment: {
    id: "pay-row-1",
    paymentIntent: "order_1",
    gatewayPaymentId: "pay_1",
    buyer: { id: "user-1", name: "Priya Anderson", email: null },
    booking: null,
  },
  ...overrides,
});

const originalFetch = global.fetch;
let requests: string[] = [];
function serve(disputes: unknown[], dueThisWeek = 0) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return {
      ok: true,
      json: async () => ({
        disputes,
        total: disputes.length,
        page: 1,
        limit: 20,
        totalPages: 1,
        dueThisWeek,
      }),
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
      <DisputesPage />
    </QueryClientProvider>,
  );
}
const table = () => within(screen.getByRole("table"));
const paramsOf = (url: string) =>
  Object.fromEntries(new URL(url, "http://test").searchParams);
/** The cells of the row that holds this dispute id. */
function rowOf(id: string) {
  const row = table().getByText(`disp_${id}`).closest("tr");
  if (!row) throw new Error(`No row for ${id}`);
  return within(row);
}

beforeEach(() => {
  mockPush.mockReset();
  mockSearch = new URLSearchParams();
  mockCanManage = true;
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("what it asks for", () => {
  it("opens on the open set the Disputes badge counts", async () => {
    serve([]);
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({
      state: "open",
      page: "1",
      limit: "20",
    });
    // An empty queue, not an empty search.
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
  });

  it("sends the state, the search and the days the URL holds; all is no state at all", async () => {
    mockSearch = new URLSearchParams(
      "state=lost&q=disp_9&from=2026-12-01&to=2026-12-09",
    );
    serve([]);
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({
      state: "lost",
      search: "disp_9",
      from: "2026-12-01",
      to: "2026-12-09",
      page: "1",
      limit: "20",
    });
  });

  it("reads state=all as every dispute, and an unknown state as the open set", async () => {
    mockSearch = new URLSearchParams("state=all&from=2026-12-09&to=2026-12-09");
    serve([]);
    const first = renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({
      from: "2026-12-09",
      to: "2026-12-09",
      page: "1",
      limit: "20",
    });
    first.unmount();

    mockSearch = new URLSearchParams("state=WARNING_CLOSED");
    serve([]);
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0]).state).toBe("open");
  });

  it("has one select, the state, shown as Open by default: no gateway filter", async () => {
    serve([dispute("a")]);
    renderPage();
    await screen.findAllByText("disp_a");
    const selects = screen.getAllByRole("combobox");
    expect(selects).toHaveLength(1);
    expect(selects[0].textContent).toBe("Open");
  });
});

describe("what it shows", () => {
  it("counts down to the response date, reads overdue once it passes, and shows a dash when nothing is due", async () => {
    serve([
      dispute("late", { dueAt: inDays(-2.5) }),
      dispute("soon", { dueAt: inDays(1.5) }),
      dispute("later", {
        status: "WARNING_NEEDS_RESPONSE",
        dueAt: inDays(9.5),
      }),
      dispute("review", { status: "UNDER_REVIEW", dueAt: inDays(-1) }),
    ]);
    renderPage();
    await screen.findAllByText("disp_late");

    const headers = table()
      .getAllByRole("columnheader")
      .map((th) => th.textContent);
    expect(headers).toEqual([
      "Days left",
      "Payer",
      "Amount",
      "Reason",
      "State",
      "Opened",
      "Dispute id",
    ]);

    const late = rowOf("late").getByText("Overdue by 3 days");
    expect(late.className).toContain("text-destructive");
    const soon = rowOf("soon").getByText("2 days left");
    expect(soon.className).toContain("text-destructive");
    const later = rowOf("later").getByText("10 days left");
    expect(later.className).not.toContain("text-destructive");
    // Evidence is in: the date is the bank's to keep, not ours.
    expect(rowOf("review").queryByText(/Overdue|left/)).toBeNull();
  });

  it("shows each stored status as one of the five states", async () => {
    serve([
      dispute("a", { status: "WARNING_NEEDS_RESPONSE" }),
      dispute("b", { status: "WARNING_UNDER_REVIEW" }),
      dispute("c", { status: "CHARGE_REFUNDED" }),
      dispute("d", { status: "WARNING_CLOSED" }),
      dispute("e", { status: "LOST" }),
      dispute("f", { status: "WON" }),
    ]);
    renderPage();
    await screen.findAllByText("disp_a");
    expect(rowOf("a").getByText("Needs response")).toBeInTheDocument();
    expect(rowOf("b").getByText("Under review")).toBeInTheDocument();
    expect(rowOf("c").getByText("Closed")).toBeInTheDocument();
    expect(rowOf("d").getByText("Closed")).toBeInTheDocument();
    expect(rowOf("e").getByText("Lost")).toBeInTheDocument();
    expect(rowOf("f").getByText("Won")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/warning/i);
    expect(document.body.textContent).not.toMatch(/charge refunded/i);
  });

  it("links the payer, opens the dispute from the row, and copies the dispute id without opening it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    serve([dispute("a")]);
    renderPage();
    await screen.findAllByText("disp_a");
    expect(
      rowOf("a").getByRole("link", { name: /Priya Anderson/ }),
    ).toHaveAttribute("href", "/dashboard/admin/users/user-1");
    const rowLink =
      document.querySelector<HTMLAnchorElement>("a[data-row-link]");
    expect(rowLink?.getAttribute("href")).toBe("/dashboard/admin/disputes/a");
    const opened = vi.fn((e: MouseEvent) => e.preventDefault());
    rowLink?.addEventListener("click", opened);

    fireEvent.click(
      rowOf("a").getByRole("button", { name: "Copy dispute id" }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("disp_a"));
    expect(opened).not.toHaveBeenCalled();
  });
});

describe("the summary line", () => {
  it("says how many disputes need a response this week", async () => {
    serve([dispute("a")], 2);
    renderPage();
    expect(
      await screen.findByText("2 disputes need a response this week"),
    ).toBeInTheDocument();
  });

  it("counts one in the singular", async () => {
    serve([dispute("a")], 1);
    renderPage();
    expect(
      await screen.findByText("1 dispute needs a response this week"),
    ).toBeInTheDocument();
  });

  it("is hidden at zero, and there is no alert and no tiles", async () => {
    serve([dispute("a")], 0);
    renderPage();
    await screen.findAllByText("disp_a");
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/this week/);
    for (const gone of [
      "Urgent",
      "Total Disputes",
      "Stripe",
      "Gateway",
      "gateway's dashboard",
    ]) {
      expect(text).not.toContain(gone);
    }
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

it("gives the search the toolbar's free width and says the email search is exact", async () => {
  serve([]);
  renderPage();
  await waitFor(() => expect(requests.length).toBeGreaterThan(0));
  const search = screen.getByPlaceholderText(
    "Dispute id, payment id or exact email",
  );
  expect(search.closest(".grow")).toHaveClass("min-w-0", "basis-80");
});

it("does not offer an email search to a viewer who is not sent payer emails", async () => {
  mockCanManage = false;
  serve([]);
  renderPage();
  await waitFor(() => expect(requests.length).toBeGreaterThan(0));
  expect(
    screen.getByPlaceholderText("Dispute id or payment id"),
  ).toBeInTheDocument();
});
