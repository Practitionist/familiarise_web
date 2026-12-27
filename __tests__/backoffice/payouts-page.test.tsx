/**
 * @vitest-environment jsdom
 */

/**
 * The Payouts page: page tabs in the URL and who sees each, the payouts table
 * with its status group, search and day range in the URL, and the Earnings and
 * Organisations tabs with a picker where a typed id used to be.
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
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const PAGE = "/dashboard/admin/money/payouts";
let mockSurfaces: "all" | string[] = vi.hoisted(() => "all");

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/dashboard/admin/money/payouts",
  // The page reads the address the test set, as the App Router would hand it over.
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      role: "ADMIN",
      viewerId: "admin-1",
      can: (surface: string) =>
        mockSurfaces === "all" || mockSurfaces.includes(surface),
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (...args: Parameters<typeof fetch>) => global.fetch(...args),
}));
vi.mock(
  "../../components/ui/select",
  async () =>
    await vi.importActual<typeof import("../fixtures/native-select")>(
      "../fixtures/native-select",
    ),
);

import { PayoutsPage } from "../../components/dashboard/backoffice/payouts/PayoutsPage";
import {
  ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS,
  ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE_PAISE,
  ORG_PAYOUT_PLATFORM_APPROVAL_WINDOW_MS,
} from "../../lib/payments/payouts/payout-requirements";
import { formatCurrencyAmountDroppingZeroFraction } from "../../utils/formatting";

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const payout = (overrides: Record<string, unknown> = {}) => ({
  id: "cm9payout00000000000000aa",
  expertProfileId: "profile-1",
  expertUserId: "user-1",
  expertName: "Asha Rao",
  expertEmail: "asha@example.test",
  amountPaise: 1_250_050,
  currency: "INR",
  status: "PENDING",
  method: "BANK_TRANSFER",
  provider: "RAZORPAY",
  isInstant: false,
  earningsCount: 3,
  approvedAt: null,
  processedAt: null,
  failureReason: null,
  gatewayUtr: null,
  createdAt: "2026-12-08T04:00:00.000Z",
  mustPayByAt: null,
  ...overrides,
});

const earning = {
  id: "earning-1",
  paymentId: "0199a1b2-0000-7000-8000-000000000001",
  expertProfileId: "profile-ravi",
  expertSharePaise: 80_000,
  status: "HELD",
  holdUntilAt: null,
  expertProfile: {
    userId: "user-ravi",
    user: { name: "Ravi Kumar", email: "ravi@example.test" },
  },
  payment: {
    id: "0199a1b2-0000-7000-8000-000000000001",
    buyer: null,
    booking: null,
  },
};

const PAGINATION = { total: 1, limit: 20, offset: 0, hasMore: false };

interface Served {
  payouts?: unknown[];
  orgPayouts?: unknown[];
  expert?: unknown;
  organization?: unknown;
  lookup?: unknown[];
}

let requests: { url: string; init?: RequestInit }[] = [];

function bodyFor(url: string, served: Served): unknown {
  if (url.startsWith("/api/admin/earnings")) {
    return {
      earnings: [earning],
      pagination: PAGINATION,
      expert: served.expert ?? null,
    };
  }
  if (url.startsWith("/api/admin/org-payouts")) {
    const orgPayouts = served.orgPayouts ?? [];
    return {
      payouts: orgPayouts,
      pagination: { ...PAGINATION, total: orgPayouts.length },
      organization: served.organization ?? null,
    };
  }
  if (url.startsWith("/api/backoffice/lookup")) {
    return { results: served.lookup ?? [] };
  }
  if (url.startsWith("/api/admin/payouts/")) {
    return { success: true, message: "Payout approved successfully" };
  }
  const payouts = served.payouts ?? [];
  return {
    payouts,
    pagination: { ...PAGINATION, total: payouts.length },
  };
}

function serve(served: Served = {}) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => bodyFor(url, served),
      headers: { get: () => null },
      blob: async () => new Blob(["csv"]),
    };
  }) as unknown as typeof fetch;
}

function renderPage(search = "") {
  window.history.replaceState(null, "", `${PAGE}${search}`);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <PayoutsPage livePayoutsEnabled />
    </QueryClientProvider>,
  );
}

const paramsOf = (url: string) =>
  Object.fromEntries(new URL(url, "http://test").searchParams);
const requestsTo = (prefix: string) =>
  requests.filter((r) => r.url.startsWith(prefix));
const tabNames = () =>
  screen.queryAllByRole("tab").map((tab) => tab.textContent);

/** Words an operator must never read on this page. */
const JARGON = /healer|\bdoors?\b|checker|consultant/i;

const originalFetch = global.fetch;
beforeEach(() => {
  mockSurfaces = "all";
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("page tabs", () => {
  it("shows an admin Payouts, Earnings and Organisations", async () => {
    serve();
    renderPage("");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(tabNames()).toEqual(["Payouts", "Earnings", "Organisations"]);
    expect(
      screen
        .getByRole("tab", { name: "Payouts" })
        .getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("opens Payouts for an old Approvals link, with no word about a second admin", async () => {
    serve({ payouts: [payout()] });
    renderPage("?tab=approvals");
    await screen.findAllByText("Asha Rao");
    expect(tabNames()).toEqual(["Payouts", "Earnings", "Organisations"]);
    // The address names a tab the page does not have: the Payouts tab opens.
    expect(requestsTo("/api/admin/payouts?")).not.toHaveLength(0);
    expect(document.body.textContent).not.toMatch(
      /second admin|another admin|different admin|two or more admins/i,
    );
  });

  it("shows a viewer who only reads payouts the list alone, with no tabs and no decisions", async () => {
    mockSurfaces = ["payouts.read"];
    serve({ payouts: [payout()] });
    renderPage("?tab=earnings");
    await screen.findAllByText("Asha Rao");
    expect(tabNames()).toEqual([]);
    expect(requestsTo("/api/admin/earnings")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Reject/ })).toBeNull();
  });

  it("opens the tab the address names, and a switch starts the other tab clean", async () => {
    serve();
    renderPage("?tab=organisations&status=all");
    await waitFor(() =>
      expect(requestsTo("/api/admin/org-payouts")).not.toHaveLength(0),
    );
    expect(
      screen
        .getByRole("tab", { name: "Organisations" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Earnings" }));
    expect(window.location.search).toBe("?tab=earnings");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Payouts" }));
    expect(window.location.search).toBe("");
  });
});

describe("Payouts tab", () => {
  it("opens on the payouts waiting for approval", async () => {
    serve();
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0].url)).toEqual({
      group: "awaiting",
      limit: "20",
      offset: "0",
    });
    expect(
      await screen.findByText("No payouts waiting for approval"),
    ).toBeTruthy();
  });

  it("sends the status, kind, search, day range and page the address holds", async () => {
    serve();
    renderPage(
      "?status=paid&kind=instant&q=HDFC123&from=2026-12-09&to=2026-12-09&page=3",
    );
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0].url)).toEqual({
      group: "paid",
      kind: "INSTANT",
      search: "HDFC123",
      from: "2026-12-09",
      to: "2026-12-09",
      limit: "20",
      offset: "40",
    });
  });

  it("lists every status for status=all, and falls back to the default for an unknown one", async () => {
    serve();
    const first = renderPage("?status=all");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0].url).group).toBeUndefined();
    first.unmount();

    serve();
    renderPage("?status=sent");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0].url).group).toBe("awaiting");
  });

  it("writes a picked status to the address, and drops it for the default", async () => {
    serve();
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    const status = screen.getByLabelText("Status");
    expect(
      within(status)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([
      "Awaiting approval",
      "Scheduled",
      "In flight",
      "Failed or returned",
      "Paid",
      "All statuses",
    ]);
    fireEvent.change(status, { target: { value: "failed" } });
    expect(window.location.search).toBe("?status=failed");
    fireEvent.change(status, { target: { value: "awaiting" } });
    expect(window.location.search).toBe("");
  });

  it("shows a failed payout's stored reason, its bank reference and its id in full", async () => {
    serve({
      payouts: [
        payout({
          status: "FAILED",
          failureReason: "Beneficiary account closed",
          gatewayUtr: "HDFCN52026120912345",
        }),
      ],
    });
    renderPage("?status=failed");
    const table = within(await screen.findByRole("table"));
    expect(
      table.getAllByRole("columnheader").map((h) => h.textContent),
    ).toEqual([
      "When",
      "Expert",
      "Amount",
      "Status",
      "Failure reason",
      "Bank reference",
      "Payout id",
      // The row-actions column has no heading.
      expect.any(String),
    ]);
    expect(table.getByText("Beneficiary account closed")).toBeTruthy();
    expect(table.getByText("HDFCN52026120912345")).toBeTruthy();
    expect(table.getByText("cm9payout00000000000000aa")).toBeTruthy();
    expect(table.getByText("₹12,500.50")).toBeTruthy();
    // No decision on a payout that is not waiting for approval.
    expect(table.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("keeps a waiting payout's row narrow enough for its decisions: date over time, and a capped id that still carries all of it", async () => {
    serve({ payouts: [payout()] });
    renderPage();
    const table = within(await screen.findByRole("table"));
    // Two lines, each with its UTC reading, in place of one long one.
    expect(table.getByText("8 Dec 2026")).toHaveAttribute(
      "title",
      "IST day · 8 Dec 2026, 4:00 am UTC",
    );
    expect(table.getByText("9:30 am IST")).toHaveAttribute(
      "title",
      "8 Dec 2026, 4:00 am UTC",
    );
    expect(table.getByText("Created")).toBeTruthy();
    // The id never wraps: its cell is capped, and the text, the title and the
    // copy button all hold the whole id.
    const id = table.getByText("cm9payout00000000000000aa");
    expect(id.closest("td")).toHaveClass("max-w-[8rem]");
    expect(id).toHaveClass("truncate");
    expect(id).not.toHaveClass("break-all");
    expect(id).toHaveAttribute("title", "cm9payout00000000000000aa");
    expect(table.getByRole("button", { name: "Copy payout id" })).toBeTruthy();
    expect(table.getByRole("button", { name: /Approve/ })).toBeTruthy();
    expect(table.getByRole("button", { name: /Reject/ })).toBeTruthy();
  });

  it("approves a waiting payout from its row with a reason, through the payout's own route", async () => {
    serve({ payouts: [payout({ amountPaise: 75_000 })] });
    renderPage();
    const table = within(await screen.findByRole("table"));
    fireEvent.click(table.getByRole("button", { name: /Approve/ }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("₹750.00 to Asha Rao.")).toBeTruthy();
    fireEvent.change(dialog.getByLabelText(/Reason for approving/), {
      target: { value: "Bank details verified" },
    });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Approve" }));
    });
    const [decision] = requestsTo("/api/admin/payouts/");
    expect(decision.url).toBe("/api/admin/payouts/cm9payout00000000000000aa");
    expect(decision.init?.method).toBe("POST");
    expect(JSON.parse(String(decision.init?.body))).toEqual({
      action: "approve",
      reason: "Bank details verified",
    });
  });

  it("asks for APPROVE on a payout of ₹10,000 or more, says it cannot be taken back, and sends the word", async () => {
    serve({ payouts: [payout()] });
    renderPage();
    const table = within(await screen.findByRole("table"));
    fireEvent.click(table.getByRole("button", { name: /Approve/ }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("note").textContent).toMatch(
      /cannot be taken back/,
    );
    fireEvent.change(dialog.getByLabelText(/Reason for approving/), {
      target: { value: "Bank details verified" },
    });
    const confirm = dialog.getByRole("button", { name: "Approve" });
    expect(confirm).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/to confirm/), {
      target: { value: "APPROVE" },
    });
    expect(confirm).toBeEnabled();
    await act(async () => {
      fireEvent.click(confirm);
    });
    const [decision] = requestsTo("/api/admin/payouts/");
    expect(JSON.parse(String(decision.init?.body))).toEqual({
      action: "approve",
      reason: "Bank details verified",
      confirm: "APPROVE",
    });
  });

  it("exports the filters the list sends, without its paging", async () => {
    serve({ payouts: [payout()] });
    renderPage("?status=failed&q=asha&from=2026-12-01");
    await screen.findAllByText("Asha Rao");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    });
    const exported = requests.find((r) => r.url.includes("format=csv"));
    expect(paramsOf(exported?.url ?? "")).toEqual({
      group: "failed",
      search: "asha",
      from: "2026-12-01",
      format: "csv",
    });
  });
});

describe("Earnings tab", () => {
  it("has a picker in place of the typed ids", async () => {
    serve();
    renderPage("?tab=earnings");
    await waitFor(() =>
      expect(requestsTo("/api/admin/earnings")).not.toHaveLength(0),
    );
    expect(paramsOf(requestsTo("/api/admin/earnings")[0].url)).toEqual({
      status: "HELD",
      limit: "20",
      offset: "0",
    });
    expect(screen.getByRole("combobox", { name: "Expert" })).toBeTruthy();
    expect(screen.queryByLabelText("Expert profile id")).toBeNull();
    expect(screen.queryByPlaceholderText("Expert profile id")).toBeNull();
    expect(screen.queryByPlaceholderText("Payment id")).toBeNull();
  });

  it("still opens on the expert an expertProfileId link names, and names them from the list's answer", async () => {
    serve({
      expert: {
        id: "user-ravi",
        name: "Ravi Kumar",
        email: "ravi@example.test",
      },
    });
    renderPage("?tab=earnings&expertProfileId=profile-ravi");
    await waitFor(() =>
      expect(requestsTo("/api/admin/earnings")).not.toHaveLength(0),
    );
    expect(paramsOf(requestsTo("/api/admin/earnings")[0].url)).toMatchObject({
      expertProfileId: "profile-ravi",
      status: "HELD",
    });
    // The picked expert shows by name; the search box gives way to it.
    expect(await screen.findByText("· ravi@example.test")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Expert" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(window.location.search).toBe("?tab=earnings");
  });

  it("searches people by name and keeps the pick in the address", async () => {
    serve({
      lookup: [
        {
          kind: "organization",
          id: "org-9",
          title: "Ravi Traders",
          detail: "ravi-traders · Active",
          href: "/dashboard/admin/organizations/org-9",
        },
        {
          kind: "person",
          id: "user-ravi",
          title: "Ravi Kumar",
          detail: "ravi@example.test · Expert",
          href: "/dashboard/admin/users/user-ravi",
        },
      ],
    });
    renderPage("?tab=earnings");
    const box = await screen.findByRole("combobox", { name: "Expert" });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "ravi" } });
    const option = await screen.findByRole("option", { name: /Ravi Kumar/ });
    expect(paramsOf(requestsTo("/api/backoffice/lookup")[0].url)).toEqual({
      tree: "admin",
      q: "ravi",
    });
    // Only people are offered for an expert.
    expect(screen.queryByRole("option", { name: /Ravi Traders/ })).toBeNull();
    fireEvent.mouseDown(option);
    expect(window.location.search).toBe("?tab=earnings&expert=user-ravi");
  });

  it("filters by the picked person's user id", async () => {
    serve();
    renderPage("?tab=earnings&expert=user-ravi&status=all&q=pay_Q1w2e3");
    await waitFor(() =>
      expect(requestsTo("/api/admin/earnings")).not.toHaveLength(0),
    );
    expect(paramsOf(requestsTo("/api/admin/earnings")[0].url)).toEqual({
      expertUserId: "user-ravi",
      paymentId: "pay_Q1w2e3",
      limit: "20",
      offset: "0",
    });
  });
});

describe("Organisations tab", () => {
  it("has a picker in place of the typed organisation id, and filters by the pick in the address", async () => {
    serve({ organization: { id: "org-9", name: "Ravi Traders" } });
    renderPage("?tab=organisations&org=org-9");
    await waitFor(() =>
      expect(requestsTo("/api/admin/org-payouts")).not.toHaveLength(0),
    );
    expect(paramsOf(requestsTo("/api/admin/org-payouts")[0].url)).toEqual({
      status: "PENDING",
      orgId: "org-9",
      limit: "20",
      offset: "0",
    });
    expect(await screen.findByText("Ravi Traders")).toBeTruthy();
    expect(screen.queryByLabelText("Organisation id")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(window.location.search).toBe("?tab=organisations");
  });

  it("states the co-approval rule from its constants and who the server refuses", async () => {
    serve({
      orgPayouts: [
        {
          id: "cm9orgpayout0000000000aa",
          organizationId: "org-9",
          organization: { name: "Ravi Traders", slug: "ravi-traders" },
          amountPaise: 6_000_000,
          currency: "INR",
          status: "PENDING",
          createdAt: "2026-12-08T04:00:00.000Z",
          platformApprovalRequiredAt: "2026-12-09T04:00:00.000Z",
          platformHeldAt: null,
          createdByUser: null,
          orgApprovedByUser: null,
          approvedByUser: null,
        },
      ],
    });
    renderPage("?tab=organisations");
    const above = formatCurrencyAmountDroppingZeroFraction(
      ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE_PAISE,
      "INR",
    );
    const days = ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS / 86_400_000;
    const window = ORG_PAYOUT_PLATFORM_APPROVAL_WINDOW_MS / 86_400_000;
    expect(
      await screen.findByText(
        `An organisation payout that takes the organisation above ${above} approved, sent or paid in ${window} days, or was created within ${days} days of a change to its payout account, needs your approval after the organisation approves it.`,
      ),
    ).toBeTruthy();
    const table = within(await screen.findByRole("table"));
    fireEvent.click(table.getByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(
      /approved it for the organisation, or created it as one of its members/,
    );
    expect(dialog.textContent).toMatch(
      /A payout you started from the back office is yours to approve/,
    );
    expect(dialog.textContent).not.toMatch(/you created or approved/);
    const scoped = within(dialog);
    expect(scoped.getByRole("note").textContent).toMatch(
      /cannot be taken back/,
    );
    fireEvent.change(scoped.getByLabelText(/Reason/), {
      target: { value: "Checked the bank proof" },
    });
    const confirm = scoped.getByRole("button", { name: "Approve" });
    expect(confirm).toBeDisabled();
    fireEvent.change(scoped.getByLabelText(/to confirm/), {
      target: { value: "APPROVE" },
    });
    expect(confirm).toBeEnabled();
    await act(async () => {
      fireEvent.click(confirm);
    });
    const [approval] = requestsTo("/api/admin/org-payouts/");
    expect(approval.url).toBe(
      "/api/admin/org-payouts/cm9orgpayout0000000000aa/approve",
    );
    expect(JSON.parse(String(approval.init?.body))).toEqual({
      reason: "Checked the bank proof",
      confirm: "APPROVE",
    });
  });

  it("offers the search box when no organisation is picked", async () => {
    serve();
    renderPage("?tab=organisations");
    expect(
      await screen.findByRole("combobox", { name: "Organisation" }),
    ).toBeTruthy();
  });
});

describe("wording", () => {
  it.each(["", "?tab=earnings", "?tab=organisations"])(
    "renders no internal vocabulary on %s",
    async (search) => {
      serve({ payouts: [payout({ status: "PENDING" })] });
      renderPage(search);
      await waitFor(() => expect(requests.length).toBeGreaterThan(0));
      await screen.findAllByRole("tab");
      expect(document.body.textContent).not.toMatch(JARGON);
      for (const el of document.querySelectorAll(
        "[aria-label],[placeholder]",
      )) {
        expect(el.getAttribute("aria-label") ?? "").not.toMatch(JARGON);
        expect(el.getAttribute("placeholder") ?? "").not.toMatch(JARGON);
      }
    },
  );
});
