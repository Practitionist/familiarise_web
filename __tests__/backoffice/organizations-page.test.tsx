/**
 * @vitest-environment jsdom
 */

/**
 * The Organizations page: three tabs in the URL with Leads for whoever may
 * manage leads, the All table without the old capability column, and the Needs
 * action rows with why each is there and the SSO approval sent from the row.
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
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: vi.fn() }),
  usePathname: () => "/dashboard/admin/organizations",
  useSearchParams: () => mockSearch,
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockReauthFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (...args: unknown[]) => mockReauthFetch(...args),
}));
vi.mock("../../components/dashboard/backoffice/organizations/LeadsTab", () => ({
  LeadsTab: () => <div>The lead pipeline</div>,
}));

import OrganizationsPageClient from "../../app/dashboard/(backoffice)/[tree]/organizations/OrganizationsPageClient";
import { BackofficeCapabilityProvider } from "../../components/dashboard/backoffice/BackofficeCapabilityProvider";
import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";
import type { BackofficeCapability } from "../../lib/backoffice/capability";
import { resolveBackofficeCapability } from "../../lib/backoffice/capability";
import {
  ORGANIZATION_TAB_LABEL,
  organizationTabs,
} from "../../lib/backoffice/organization-tabs";

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const base = {
  id: "org-1",
  name: "Acme Learning",
  slug: "acme",
  status: "ACTIVE",
  billingEmail: "billing@acme.test",
  createdAt: "2026-03-01T04:00:00.000Z",
  billingAccount: {
    id: "ba-1",
    fundingSource: "WALLET",
    currency: "INR",
    walletBalancePaise: 12_000_000,
  },
  owner: { id: "u-1", name: "Rhea Mehta", email: "rhea@acme.test" },
  // 20:00 UTC on 1 Dec is 01:30 on 2 Dec in India.
  lastBookingAt: "2026-12-01T20:00:00.000Z",
  awaitingVerification: false,
  _count: { orgMemberships: 42 },
  needsAction: null,
};
const waiting = {
  ...base,
  awaitingVerification: true,
  needsAction: {
    reasons: ["SSO_APPROVAL", "WALLET_FROZEN", "INVOICE_OVERDUE"],
    pendingSso: [
      {
        providerId: "oidc-acme",
        issuer: "https://idp.acme.test",
        domains: ["acme.test", "acme.example"],
      },
    ],
    overdueInvoices: 2,
  },
};

const originalFetch = global.fetch;
let listRequests: URL[] = [];
function serve(rows: unknown[]) {
  listRequests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    listRequests.push(new URL(String(input), "http://test"));
    return {
      ok: true,
      json: async () => ({
        data: rows,
        pagination: { total: rows.length, page: 1, limit: 25, pages: 1 },
      }),
    };
  }) as unknown as typeof fetch;
}

function renderPage(search = "", capability?: BackofficeCapability) {
  mockSearch = new URLSearchParams(search);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider
        value={capability ?? resolveBackofficeCapability("ADMIN", "admin")!}
        viewerId="op-1"
      >
        <OrganizationsPageClient />
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

const tabs = () => screen.getAllByRole("tab").map((tab) => tab.textContent);
const table = async () => within(await screen.findByRole("table"));
const headers = async () =>
  (await table()).getAllByRole("columnheader").map((th) => th.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  serve([base]);
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("the tabs", () => {
  it("shows Leads only to a viewer who may manage leads", () => {
    const allow =
      (granted: BackofficeSurface[]) => (surface: BackofficeSurface) =>
        granted.includes(surface);
    expect(
      organizationTabs(allow(["organizations.manage", "leads.manage"])),
    ).toEqual(["all", "needs-action", "leads"]);
    expect(organizationTabs(allow(["organizations.manage"]))).toEqual([
      "all",
      "needs-action",
    ]);
    expect(ORGANIZATION_TAB_LABEL).toEqual({
      all: "All",
      "needs-action": "Needs action",
      leads: "Leads",
    });
  });

  it("an admin sees All, Needs action and Leads, and opens on All", async () => {
    renderPage();
    expect(tabs()).toEqual(["All", "Needs action", "Leads"]);
    expect(screen.getByRole("tab", { name: "All" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await table();
    expect(listRequests[0].searchParams.get("view")).toBeNull();
  });

  it("opens the tab the URL names", () => {
    renderPage("tab=leads");
    expect(screen.getByRole("tab", { name: "Leads" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("The lead pipeline")).toBeInTheDocument();
  });

  it("a viewer without the leads grant sees no Leads tab, and ?tab=leads opens All", async () => {
    // The staff tree's grants hold neither organisations nor leads; the tab gate reads only the latter.
    renderPage("tab=leads", resolveBackofficeCapability("STAFF", "staff")!);
    expect(tabs()).toEqual(["All", "Needs action"]);
    expect(screen.queryByText("The lead pipeline")).not.toBeInTheDocument();
    await table();
  });

  it("puts the chosen tab in the URL, and no query for All", () => {
    const replaceState = vi.spyOn(window.history, "replaceState");
    const first = renderPage();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Needs action" }));
    expect(replaceState).toHaveBeenLastCalledWith(
      null,
      "",
      "/dashboard/admin/organizations?tab=needs-action",
    );
    first.unmount();

    renderPage("tab=needs-action");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "All" }));
    expect(replaceState).toHaveBeenLastCalledWith(
      null,
      "",
      "/dashboard/admin/organizations",
    );
    replaceState.mockRestore();
  });
});

describe("the All tab", () => {
  it("has the owner, members, funding, wallet balance, last booking and status, and no Can column", async () => {
    renderPage();
    expect(await headers()).toEqual([
      "Organisation",
      "Owner",
      "Members",
      "Funding",
      "Wallet balance",
      "Last booking",
      "Status",
    ]);
    expect(screen.queryByText("Can")).not.toBeInTheDocument();
    expect(screen.queryByText(/Sponsor/)).not.toBeInTheDocument();
  });

  it("links the organisation and its owner, and puts funding, balance and the last booking in words", async () => {
    renderPage();
    const rows = await table();
    expect(rows.getByRole("link", { name: "Acme Learning" })).toHaveAttribute(
      "href",
      "/dashboard/admin/organizations/org-1",
    );
    expect(rows.getByRole("link", { name: /Rhea Mehta/ })).toHaveAttribute(
      "href",
      "/dashboard/admin/users/u-1",
    );
    expect(rows.getByText("42")).toBeInTheDocument();
    expect(rows.getByText("Wallet")).toBeInTheDocument();
    expect(rows.getByText("₹1,20,000.00")).toBeInTheDocument();
    // The India day, not the UTC one.
    expect(rows.getByText("2 Dec 2026")).toBeInTheDocument();
    expect(rows.getByText("Active")).toBeInTheDocument();
  });

  it("says so when an organisation has no owner, billing account or booking", async () => {
    serve([
      { ...base, owner: null, billingAccount: null, lastBookingAt: null },
    ]);
    renderPage();
    const rows = await table();
    expect(rows.getByText("No owner")).toBeInTheDocument();
    expect(rows.getByText("No billing account")).toBeInTheDocument();
    expect(rows.getByText("Never")).toBeInTheDocument();
  });

  it("reads the search, status and page from the URL", async () => {
    renderPage("q=acme.test&status=SUSPENDED&page=2");
    await table();
    const sent = listRequests[0].searchParams;
    expect(listRequests[0].pathname).toBe("/api/admin/organizations");
    expect(sent.get("search")).toBe("acme.test");
    expect(sent.get("status")).toBe("SUSPENDED");
    expect(sent.get("page")).toBe("2");
    expect(
      screen.getByPlaceholderText("Name, domain, GSTIN or owner email"),
    ).toHaveValue("acme.test");
  });

  it("offers to clear a search that matched nothing", async () => {
    serve([]);
    renderPage("q=nobody");
    expect(
      await screen.findByText("Nothing matches these filters"),
    ).toBeInTheDocument();
  });

  it("opens the row under the cursor with j and Enter", async () => {
    renderPage();
    await table();
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(mockPush).toHaveBeenCalledWith(
      "/dashboard/admin/organizations/org-1",
    );
  });
});

describe("the Needs action tab", () => {
  beforeEach(() => serve([waiting]));

  it("asks for the organisations waiting on an operator", async () => {
    renderPage("tab=needs-action");
    await table();
    expect(listRequests[0].searchParams.get("view")).toBe("needs-action");
  });

  it("says why each row is there, with the providers and the invoice count", async () => {
    renderPage("tab=needs-action");
    const rows = await table();
    expect(await headers()).toEqual([
      "Organisation",
      "Owner",
      "Why",
      "Status",
      // The row's own action.
      expect.any(String),
    ]);
    expect(rows.getByText("SSO approval pending")).toBeInTheDocument();
    expect(
      rows.getByText("oidc-acme (acme.test, acme.example)"),
    ).toBeInTheDocument();
    expect(rows.getByText("Wallet frozen")).toBeInTheDocument();
    expect(rows.getByText("Invoice overdue")).toBeInTheDocument();
    expect(rows.getByText("2 invoices")).toBeInTheDocument();
  });

  it("links a row that is also awaiting verification to the Verification page's Organizations tab", async () => {
    renderPage("tab=needs-action");
    const rows = await table();
    expect(
      rows.getByRole("link", { name: "Also awaiting verification" }),
    ).toHaveAttribute(
      "href",
      "/dashboard/admin/verification?tab=organizations",
    );
  });

  it("shows no card above the list", async () => {
    renderPage("tab=needs-action");
    await table();
    expect(screen.queryByText("Pending SSO approvals")).not.toBeInTheDocument();
  });

  it("approves the provider from the row: the approval route, with the reason, on a fresh sign-in", async () => {
    mockReauthFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ providerId: "oidc-acme", domainVerified: true }),
    });
    renderPage("tab=needs-action");
    const rows = await table();
    fireEvent.click(rows.getByRole("button", { name: "Approve SSO" }));

    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByText("Approve oidc-acme for Acme Learning?"),
    ).toBeInTheDocument();
    const confirm = dialog.getByRole("button", { name: "Approve" });
    // The route requires a reason, so the dialog does.
    expect(confirm).toBeDisabled();
    fireEvent.change(dialog.getByLabelText("Reason"), {
      target: { value: "DNS claim checked" },
    });
    fireEvent.click(confirm);

    await waitFor(() => expect(mockReauthFetch).toHaveBeenCalledTimes(1));
    const [url, init] = mockReauthFetch.mock.calls[0];
    expect(url).toBe(
      "/api/admin/organizations/org-1/sso-providers/oidc-acme/approval",
    );
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      approve: true,
      reason: "DNS claim checked",
    });
    // The list is read again once the approval lands.
    await waitFor(() => expect(listRequests.length).toBeGreaterThan(1));
  });

  it("keeps the dialog open with the route's refusal", async () => {
    mockReauthFetch.mockResolvedValue({
      ok: false,
      json: async () => ({
        error:
          "This organization has no verified DNS claim for acme.test, so its provider cannot be approved.",
        code: "DOMAIN_NOT_VERIFIED",
      }),
    });
    renderPage("tab=needs-action");
    fireEvent.click(
      (await table()).getByRole("button", { name: "Approve SSO" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Reason"), {
      target: { value: "DNS claim checked" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Approve" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "no verified DNS claim for acme.test",
    );
  });

  it("names each provider on its button when several wait", async () => {
    serve([
      {
        ...waiting,
        needsAction: {
          ...waiting.needsAction,
          pendingSso: [
            ...waiting.needsAction.pendingSso,
            {
              providerId: "oidc-two",
              issuer: "https://idp2.acme.test",
              domains: ["two.test"],
            },
          ],
        },
      },
    ]);
    renderPage("tab=needs-action");
    const rows = await table();
    expect(
      rows.getByRole("button", { name: "Approve oidc-acme" }),
    ).toBeInTheDocument();
    expect(
      rows.getByRole("button", { name: "Approve oidc-two" }),
    ).toBeInTheDocument();
  });

  it("offers no approval on a row with no provider waiting, and reads as caught up when empty", async () => {
    serve([
      {
        ...waiting,
        needsAction: {
          reasons: ["WALLET_FROZEN"],
          pendingSso: [],
          overdueInvoices: 0,
        },
      },
    ]);
    const first = renderPage("tab=needs-action");
    await table();
    expect(
      screen.queryByRole("button", { name: /Approve/ }),
    ).not.toBeInTheDocument();
    first.unmount();

    serve([]);
    renderPage("tab=needs-action");
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
  });
});
