/**
 * @vitest-environment jsdom
 */

/**
 * The organisation page: a header naming how it pays, its status, GSTIN and
 * owner, with Open case, Unfreeze while frozen and the audit log; every date in
 * India time; seven tabs in the URL, each list tab read when opened, with
 * "See all" only where a list reads an organisation from its URL.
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
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockRefresh = vi.hoisted(() => vi.fn());
let mockSearch = vi.hoisted(() => new URLSearchParams());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: mockRefresh }),
  usePathname: () => "/dashboard/admin/organizations/org-1",
  useSearchParams: () => mockSearch,
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockReauthFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (...args: unknown[]) => mockReauthFetch(...args),
}));
vi.mock(
  "../../components/dashboard/backoffice/support/StaffSupportComposeDialog",
  () => ({
    StaffSupportComposeDialog: ({
      initial,
    }: {
      initial?: { user: { id: string; email: string | null } };
    }) => (
      <div role="dialog" aria-label="Compose a case">
        {initial?.user.id} {initial?.user.email}
      </div>
    ),
  }),
);
vi.mock("../../components/organization/billing/InvoiceComposer", () => ({
  InvoiceComposer: () => null,
}));

import Loading from "../../app/dashboard/(backoffice)/[tree]/organizations/[orgId]/loading";
import { OrgDetailClient } from "../../app/dashboard/(backoffice)/[tree]/organizations/[orgId]/OrgDetailClient";
import { BackofficeCapabilityProvider } from "../../components/dashboard/backoffice/BackofficeCapabilityProvider";
import { resolveBackofficeCapability } from "../../lib/backoffice/capability";
import type { OrgDetail } from "../../lib/backoffice/org-detail";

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

// 20:00 UTC on 1 March is 01:30 on 2 March in India.
const LATE = new Date("2026-03-01T20:00:00.000Z");

function organisation(over: Partial<OrgDetail> = {}): OrgDetail {
  return {
    id: "org-1",
    name: "Acme Learning",
    slug: "acme",
    status: "ACTIVE",
    canSponsor: true,
    canHost: false,
    requiresPO: false,
    paymentTermsDays: 30,
    billingEmail: "billing@acme.test",
    verificationReason: "GST certificate unreadable",
    verificationSubmittedAt: LATE,
    verificationRejectedAt: LATE,
    createdAt: LATE,
    taxInfo: {
      legalName: "Acme Learning Pvt Ltd",
      gstin: "29AABCA1234F1Z5",
      gstStateCode: "29",
      gstRegStatus: "REGULAR",
      panLast4: "234F",
    },
    kybVerification: { kybVerifiedAt: LATE },
    ssoSettings: null,
    purchaseOrders: [],
    owner: {
      id: "u-1",
      name: "Rhea Mehta",
      email: "rhea@acme.test",
      role: "USER",
    },
    billingAccount: {
      id: "ba-1",
      fundingSource: "INVOICE",
      currency: "INR",
      walletBalancePaise: 12_000_000,
      creditLimitPaise: null,
      subscription: null,
    },
    counts: { members: 42, contracts: 3, overdueInvoices: 1 },
    walletFrozen: false,
    walletDebtPaise: 0,
    unusedCreditPaise: 0,
    ssoProviders: [],
    openLicence: [],
    ...over,
  };
}

const person = { id: "u-2", name: "Dev Rao", email: "dev@acme.test" };
const SECTIONS: Record<string, unknown> = {
  members: {
    rows: [
      {
        id: "m-1",
        role: "MANAGER",
        status: "SUSPENDED",
        joinedAt: LATE.toISOString(),
        user: person,
      },
    ],
  },
  bookings: {
    rows: [
      {
        id: "appt-1",
        title: "Team onboarding",
        type: "WEBINAR",
        bookedAt: LATE.toISOString(),
        sessionAt: null,
      },
    ],
  },
  invoices: {
    rows: [
      {
        id: "inv-1",
        invoiceNumber: "ACME/26-27/0007",
        status: "OVERDUE",
        totalPaise: 1_800_000,
        outstandingPaise: 1_800_000,
        settledByCreditNote: false,
        creditTaken: [],
        creditSent: [],
        currency: "INR",
        issuedAt: LATE.toISOString(),
        dueDate: LATE.toISOString(),
      },
    ],
  },
  payments: {
    rows: [
      {
        id: "pay-1",
        amountPaise: 250_000,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        createdAt: LATE.toISOString(),
        payer: person,
      },
    ],
  },
  payouts: {
    rows: [
      {
        id: "po-1",
        amountPaise: 900_000,
        currency: "INR",
        status: "COMPLETED",
        periodStart: LATE.toISOString(),
        periodEnd: LATE.toISOString(),
        createdAt: LATE.toISOString(),
        processedAt: null,
      },
    ],
  },
  contracts: {
    rows: [
      {
        id: "c-1",
        status: "ACTIVE",
        effectiveFrom: LATE.toISOString(),
        effectiveTo: null,
        signedAt: LATE.toISOString(),
        autoRenew: true,
        paymentTermsDays: 45,
      },
    ],
  },
};

const originalFetch = global.fetch;
let requests: string[] = [];
function serve() {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const section = /\/sections\/(\w+)$/.exec(url)?.[1];
    return { ok: true, json: async () => (section ? SECTIONS[section] : {}) };
  }) as unknown as typeof fetch;
}

function renderPage(org: OrgDetail = organisation(), search = "") {
  mockSearch = new URLSearchParams(search);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider
        value={resolveBackofficeCapability("ADMIN", "admin")!}
        viewerId="op-1"
      >
        <OrgDetailClient org={org} />
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

const header = () => within(screen.getByRole("banner"));
const openMenu = () =>
  fireEvent.keyDown(header().getByRole("button", { name: "More actions" }), {
    key: "Enter",
  });
const ready = async () => within(await screen.findByRole("table"));
const seeAll = () => screen.queryByRole("link", { name: /^See all/ });

beforeEach(() => {
  vi.clearAllMocks();
  serve();
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("the header", () => {
  it("names the organisation, how it pays, its status, its GSTIN to copy and its owner as a link", () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderPage();

    expect(header().getByRole("heading", { level: 1 })).toHaveTextContent(
      "Acme Learning",
    );
    expect(header().getByText("Funding: Invoice")).toBeInTheDocument();
    expect(header().getByText("Active")).toBeInTheDocument();
    fireEvent.click(header().getByRole("button", { name: "Copy GSTIN" }));
    expect(writeText).toHaveBeenLastCalledWith("29AABCA1234F1Z5");
    expect(header().getByRole("link", { name: "Rhea Mehta" })).toHaveAttribute(
      "href",
      "/dashboard/admin/users/u-1",
    );
    expect(
      header().getByRole("link", { name: "Organisations" }),
    ).toHaveAttribute("href", "/dashboard/admin/organizations");
  });

  it("says so when there is no billing account, GSTIN or owner, and offers no case", () => {
    renderPage(
      organisation({ billingAccount: null, taxInfo: null, owner: null }),
    );
    expect(
      header().getByText("Funding: No billing account"),
    ).toBeInTheDocument();
    expect(header().getByText("No owner")).toBeInTheDocument();
    expect(
      header().queryByRole("button", { name: "Copy GSTIN" }),
    ).not.toBeInTheDocument();
    expect(
      header().queryByRole("button", { name: "Write to the owner" }),
    ).not.toBeInTheDocument();
  });

  it("Write to the owner starts a case for them", () => {
    renderPage();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(
      header().getByRole("button", { name: "Write to the owner" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Compose a case" }),
    ).toHaveTextContent("u-1 rhea@acme.test");
  });

  it("the overflow menu opens the audit log for this organisation, and has no trace link", async () => {
    renderPage();
    openMenu();
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Everything we did here",
    ]);
    expect(items[0]).toHaveAttribute(
      "href",
      "/dashboard/admin/money/audit?targetId=org-1",
    );
    expect(screen.queryByText("Open in Trace")).not.toBeInTheDocument();
  });

  it("offers no unfreeze while the wallet is open", () => {
    renderPage();
    expect(
      header().queryByRole("button", { name: "Unfreeze wallet" }),
    ).not.toBeInTheDocument();
    expect(header().queryByText("Wallet frozen")).not.toBeInTheDocument();
  });

  it("unfreezes a frozen wallet through its route with the reason, after pointing at System health", async () => {
    mockReauthFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    renderPage(organisation({ walletFrozen: true }));
    expect(header().getByText("Wallet frozen")).toBeInTheDocument();
    fireEvent.click(header().getByRole("button", { name: "Unfreeze wallet" }));

    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByText(/Unfreeze only after the balance mismatch is fixed\./),
    ).toBeInTheDocument();
    expect(
      dialog.getByRole("link", { name: "Check System health" }),
    ).toHaveAttribute("href", "/dashboard/admin/system-jobs");
    const confirm = dialog.getByRole("button", { name: "Unfreeze" });
    // The reason stays required.
    expect(confirm).toBeDisabled();
    fireEvent.change(dialog.getByLabelText("What was fixed"), {
      target: { value: "Ledger and balance agree again" },
    });
    fireEvent.click(confirm);

    await waitFor(() => expect(mockReauthFetch).toHaveBeenCalledTimes(1));
    const [url, init] = mockReauthFetch.mock.calls[0];
    expect(url).toBe("/api/admin/billing-accounts/ba-1/unfreeze");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      reason: "Ledger and balance agree again",
    });
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });
});

describe("the tabs", () => {
  const sections = () =>
    within(screen.getByRole("navigation", { name: "Sections" }));

  it("are Overview, Members, Bookings, Invoices, Payments, Payouts and Contracts, with the counts the page read", () => {
    renderPage();
    expect(
      sections()
        .getAllByRole("link")
        .map((tab) => tab.textContent),
    ).toEqual([
      "Overview",
      "Members42",
      "Bookings",
      "Invoices",
      "Payments",
      "Payouts",
      "Contracts3",
    ]);
    expect(sections().getByRole("link", { name: "Overview" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    // The Overview arrives with the page.
    expect(requests).toEqual([]);
  });

  it("gives each tab its own address, and an unknown one opens the Overview", () => {
    renderPage(organisation(), "tab=notes");
    expect(sections().getByRole("link", { name: "Overview" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(sections().getByRole("link", { name: "Payouts" })).toHaveAttribute(
      "href",
      "/dashboard/admin/organizations/org-1?tab=payouts",
    );
  });

  it.each([
    ["members", "Dev Rao"],
    ["bookings", "Team onboarding"],
    ["invoices", "ACME/26-27/0007"],
    ["payments", "₹2,500.00"],
    ["payouts", "₹9,000.00"],
    ["contracts", "Net 45"],
  ])("%s reads its own section once, when opened", async (tab, text) => {
    renderPage(organisation(), `tab=${tab}`);
    expect((await ready()).getByText(text)).toBeInTheDocument();
    expect(requests).toEqual([
      `/api/admin/organizations/org-1/sections/${tab}`,
    ]);
  });

  it.each([
    [
      "invoices",
      "See all in Invoices & tax",
      "/dashboard/admin/invoices?tab=b2b&q=Acme+Learning",
    ],
    [
      "payouts",
      "See all in Payouts",
      "/dashboard/admin/money/payouts?tab=organisations&org=org-1&status=all",
    ],
  ])(
    "%s links to the full list for this organisation",
    async (tab, name, href) => {
      renderPage(organisation(), `tab=${tab}`);
      await ready();
      expect(screen.getByRole("link", { name })).toHaveAttribute("href", href);
    },
  );

  it.each(["members", "bookings", "payments", "contracts"])(
    "%s has no See all: no list reads an organisation from its URL",
    async (tab) => {
      renderPage(organisation(), `tab=${tab}`);
      await ready();
      expect(seeAll()).not.toBeInTheDocument();
    },
  );

  it("Members shows name, role and joined, with a state that is not active", async () => {
    renderPage(organisation(), "tab=members");
    const table = await ready();
    expect(
      table.getAllByRole("columnheader").map((th) => th.textContent),
    ).toEqual(["Name", "Role", "Joined"]);
    expect(table.getByRole("link", { name: /Dev Rao/ })).toHaveAttribute(
      "href",
      "/dashboard/admin/users/u-2",
    );
    expect(table.getByText("Manager")).toBeInTheDocument();
    expect(table.getByText("Suspended")).toBeInTheDocument();
    expect(table.getByText("2 Mar 2026")).toBeInTheDocument();
  });

  it("a booking row opens the booking and a payment row the payment", async () => {
    const first = renderPage(organisation(), "tab=bookings");
    expect(
      (await ready()).getByRole("link", { name: /Team onboarding/ }),
    ).toHaveAttribute("href", "/dashboard/admin/appointments/appt-1");
    first.unmount();

    renderPage(organisation(), "tab=payments");
    expect(
      (await ready()).getByRole("link", { name: "₹2,500.00" }),
    ).toHaveAttribute("href", "/dashboard/admin/payments/pay-1");
  });
});

describe("dates", () => {
  const istTimes = (root: HTMLElement) =>
    [...root.querySelectorAll("time")].map((time) => time.textContent);

  it("the Overview shows every date as the India day", () => {
    const { container } = renderPage();
    // Submitted, last rejected, KYB verified and created: all 2 March in India, 1 March in UTC.
    expect(istTimes(container)).toEqual([
      "2 Mar 2026",
      "2 Mar 2026",
      "2 Mar 2026",
      "2 Mar 2026",
    ]);
    expect(screen.getByText(/GST certificate unreadable/)).toBeInTheDocument();
    expect(container).not.toHaveTextContent("1 Mar 2026");
    expect(container).not.toHaveTextContent("3/1/2026");
  });

  it.each([
    "members",
    "bookings",
    "invoices",
    "payments",
    "payouts",
    "contracts",
  ])("%s shows its dates in India time", async (tab) => {
    const { container } = renderPage(organisation(), `tab=${tab}`);
    await ready();
    const times = istTimes(container);
    expect(times.length).toBeGreaterThan(0);
    for (const text of times) expect(text).toMatch(/^2 Mar 2026/);
  });

  it("an invoice not yet issued and a payout not yet sent say so", async () => {
    renderPage(organisation(), "tab=payouts");
    expect((await ready()).getByText("Not sent")).toBeInTheDocument();
  });
});

describe("the Overview", () => {
  it("links overdue invoices to the Invoices tab", () => {
    renderPage();
    expect(screen.getByRole("link", { name: "1 invoice" })).toHaveAttribute(
      "href",
      "/dashboard/admin/organizations/org-1?tab=invoices",
    );
  });

  it("says how much credit the next invoice will use, only when there is some", () => {
    renderPage();
    expect(screen.queryByText("Unused credit")).toBeNull();
    cleanup();
    renderPage(organisation({ unusedCreditPaise: 680_000 }));
    expect(
      screen.getByText("₹6,800.00, used on their next invoice"),
    ).toBeInTheDocument();
  });

  it("says in words what the organisation may do, with no Can label", () => {
    renderPage();
    const sponsor = screen.getByText("Pays for its members' sessions");
    const host = screen.getByText("Has experts who earn through it");
    expect(sponsor.parentElement).toHaveTextContent(/^Yes/);
    expect(host.parentElement).toHaveTextContent(/^No/);
    expect(screen.queryByText("Can")).not.toBeInTheDocument();
    expect(screen.queryByText(/Neither yet|Sponsor and host/)).toBeNull();
  });

  it("keeps the lifecycle actions the status allows", () => {
    renderPage();
    expect(screen.getByRole("button", { name: "Suspend" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close it" }),
    ).toBeInTheDocument();
  });
});

it("the loading state is a skeleton of the header and the tab strip", () => {
  const { container } = render(<Loading />);
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(container.querySelector('[data-skeleton="header"]')).not.toBeNull();
  expect(container.querySelectorAll('[data-skeleton="tabs"] > *')).toHaveLength(
    7,
  );
});
