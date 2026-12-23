/**
 * @vitest-environment jsdom
 */

/**
 * Invoices & tax: the page tabs and who sees each, the two invoice tables with
 * their month, status and search in the URL, the GST register download on its
 * own tab and gone from Compliance, and the TDS tab leading with the quarters
 * waiting to be filed.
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
import { z } from "zod";

const PAGE = "/dashboard/admin/invoices";
let mockSurfaces: "all" | string[] = vi.hoisted(() => "all");
let mockBasePath = vi.hoisted(() => "/dashboard/admin");

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => "/dashboard/admin/invoices",
  // The page reads the address the test set, as the App Router would hand it over.
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: mockBasePath,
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
vi.mock(
  "../../components/ui/select",
  async () =>
    await vi.importActual<typeof import("../fixtures/native-select.vt")>(
      "../fixtures/native-select.vt",
    ),
);

import { CompliancePageClient } from "../../app/dashboard/(backoffice)/[tree]/compliance/CompliancePageClient";
import { InvoicesTaxPage } from "../../components/dashboard/backoffice/invoices/InvoicesTaxPage";
import { invoiceTaxTabs } from "../../lib/backoffice/invoice-tax-tabs";
import { tdsFilingShape } from "../../lib/backoffice/tds-schemas";
import { istDateKey } from "../../lib/compliance/ist-period";

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const consumerInvoice = (overrides: Record<string, unknown> = {}) => ({
  id: "inv-c1",
  paymentId: "pay-1",
  invoiceNumber: "FAM/26-27/000041",
  issuedAt: "2026-10-05T06:30:00.000Z",
  buyer: { id: "user-1", name: "Asha Rao", email: "asha@example.test" },
  taxableValuePaise: 100_000,
  cgstPaise: 9_000,
  sgstPaise: 9_100,
  igstPaise: 0,
  totalPaise: 118_100,
  currency: "INR",
  status: "ISSUED",
  creditNotes: [],
  booking: { id: "appt-1", type: "CONSULTATION", title: "Career coaching" },
  pdfUrl: "/api/payments/pay-1/invoice/pdf",
  ...overrides,
});

const orgInvoice = (overrides: Record<string, unknown> = {}) => ({
  id: "inv-o1",
  invoiceNumber: "ACME-2026-001",
  status: "OVERDUE",
  issuedAt: "2026-10-02T06:30:00.000Z",
  createdAt: "2026-10-01T06:30:00.000Z",
  dueDate: "2026-11-01T06:30:00.000Z",
  paidAt: null,
  organization: { id: "org-1", name: "Acme Learning" },
  gstin: "29ABCDE1234F1Z5",
  taxableValuePaise: 500_000,
  cgstPaise: 0,
  sgstPaise: 0,
  igstPaise: 90_000,
  totalPaise: 590_000,
  outstandingPaise: 240_000,
  currency: "INR",
  pdfUrl: "/api/organizations/org-1/billing-account/invoices/inv-o1/pdf",
  ...overrides,
});

const tdsRow = {
  id: "expert:cp-a",
  kind: "EXPERT",
  name: "Asha Rao",
  email: "asha@example.test",
  userId: "user-a",
  organizationId: null,
  panLast4: "234F",
  isPanVerified: true,
  sections: ["194O"],
  creditedPaise: 4_000_000,
  tdsPaise: 35_000,
  challans: ["0510308/00042"],
  certificates: [],
  recordCount: 3,
  unfiledCount: 1,
};

const quarterTwo = {
  financialYear: "2026-27",
  quarter: 2,
  totalConsultants: 1,
  totalAmountCredited: 4_000_000,
  totalTDSDeducted: 35_000,
  totalRecords: 3,
  unfiledRecords: 1,
};

interface Served {
  consumer?: unknown[];
  org?: unknown[];
  overdueCount?: number;
  due?: unknown[];
  cappedDeductees?: number;
  /** The quarter's return export; null when none was made. */
  returnExport?: null;
}

let requests: { url: string; init?: RequestInit }[] = [];

const pageOf = (invoices: unknown[]) => ({
  invoices,
  total: invoices.length,
  page: 1,
  limit: 20,
  totalPages: 1,
});

function tdsBody(url: string, served: Served, init?: RequestInit): unknown {
  if (init?.method === "POST") return { message: "Updated 3 TDS record(s)" };
  if (url.includes("view=quarter")) {
    return {
      financialYear: "2026-27",
      quarter: 2,
      rows: [tdsRow],
      total: 1,
      page: 1,
      pageSize: 20,
      cappedDeductees: served.cappedDeductees ?? null,
    };
  }
  if (url.includes("view=export")) {
    return {
      export:
        served.returnExport === null
          ? null
          : { exportedAt: "2026-10-05T01:55:00.000Z", recordCount: 3 },
    };
  }
  if (url.includes("view=due")) {
    return {
      quarters: served.due ?? [
        {
          financialYear: "2026-27",
          quarter: 2,
          tdsPaise: 50_000,
          recordCount: 3,
        },
      ],
    };
  }
  return { financialYear: "2026-27", quarters: [quarterTwo] };
}

function bodyFor(url: string, served: Served, init?: RequestInit): unknown {
  if (url.startsWith("/api/admin/tds")) return tdsBody(url, served, init);
  if (url.includes("scope=b2c")) return pageOf(served.consumer ?? []);
  if (url.includes("scope=b2b")) {
    return {
      ...pageOf(served.org ?? []),
      overdueCount: served.overdueCount ?? 0,
    };
  }
  // The Compliance page's own lists.
  return { data: [], total: 0, page: 1, pageSize: 20 };
}

function serve(served: Served = {}) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => bodyFor(url, served, init),
      headers: { get: () => null },
      blob: async () => new Blob(["csv"]),
    };
  }) as unknown as typeof fetch;
}

const withQuery = (ui: React.ReactElement) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    {ui}
  </QueryClientProvider>
);

function renderPage(search = "", tdsEnabled = true) {
  window.history.replaceState(null, "", `${PAGE}${search}`);
  return render(withQuery(<InvoicesTaxPage tdsEnabled={tdsEnabled} />));
}

const paramsOf = (url: string) =>
  Object.fromEntries(new URL(url, "http://test").searchParams);
const requestsTo = (prefix: string) =>
  requests.filter((r) => r.url.startsWith(prefix));
const tabNames = () =>
  screen.queryAllByRole("tab").map((tab) => tab.textContent);
const headersOf = (table: HTMLElement) =>
  within(table)
    .getAllByRole("columnheader")
    .map((h) => h.textContent);
const pageText = () => document.body.textContent ?? "";

const INVOICE_COLUMNS = [
  "Number",
  "Date",
  "Buyer",
  "Taxable value",
  "CGST",
  "SGST",
  "IGST",
  "Total",
  "Status",
  "PDF",
];
/** The organisation table says what is still owed, beside the total. */
const ORG_INVOICE_COLUMNS = INVOICE_COLUMNS.flatMap((header) =>
  header === "Total" ? [header, "Outstanding"] : [header],
);

const originalFetch = global.fetch;
beforeEach(() => {
  mockSurfaces = "all";
  mockBasePath = "/dashboard/admin";
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("page tabs", () => {
  it("shows an admin B2C, B2B, GST register and TDS, opening on B2C", async () => {
    serve();
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Invoices & tax",
    );
    expect(tabNames()).toEqual(["B2C", "B2B", "GST register", "TDS"]);
    expect(
      screen.getByRole("tab", { name: "B2C" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(paramsOf(requests[0].url).scope).toBe("b2c");
  });

  it("shows staff the two invoice lists only, and opens B2C for a tab they are not shown", async () => {
    mockSurfaces = ["invoices.read", "users.read"];
    serve();
    renderPage("?tab=tds&fy=2026-27&quarter=2");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(tabNames()).toEqual(["B2C", "B2B"]);
    expect(requestsTo("/api/admin/tds")).toHaveLength(0);
    expect(paramsOf(requests[0].url).scope).toBe("b2c");
  });

  it("has no TDS tab while its flag is off, whoever asks", async () => {
    serve();
    renderPage("?tab=tds", false);
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(tabNames()).toEqual(["B2C", "B2B", "GST register"]);
    expect(requestsTo("/api/admin/tds")).toHaveLength(0);
  });

  it("gates TDS on tds.read with its flag, and the GST register on the download's own permission", () => {
    const can =
      (...held: string[]) =>
      (surface: string) =>
        held.includes(surface);
    const on = { tdsEnabled: true };
    expect(invoiceTaxTabs(can("tds.read", "compliance.manage"), on)).toEqual([
      "b2c",
      "b2b",
      "gst-register",
      "tds",
    ]);
    expect(invoiceTaxTabs(can("tds.read"), on)).toEqual(["b2c", "b2b", "tds"]);
    expect(invoiceTaxTabs(can("compliance.manage"), on)).toEqual([
      "b2c",
      "b2b",
      "gst-register",
    ]);
    expect(
      invoiceTaxTabs(can("tds.read", "compliance.manage"), {
        tdsEnabled: false,
      }),
    ).toEqual(["b2c", "b2b", "gst-register"]);
  });

  it("opens the tab the address names, and a switch starts the other tab clean", async () => {
    serve();
    renderPage("?tab=b2b&status=PAID&month=2026-10");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0].url)).toMatchObject({
      scope: "b2b",
      status: "PAID",
      month: "2026-10",
    });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "TDS" }));
    expect(window.location.search).toBe("?tab=tds");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "B2C" }));
    expect(window.location.search).toBe("");
  });
});

describe("B2C tab", () => {
  it("is one table of the stored amounts, each row opening the payment it bills", async () => {
    serve({
      consumer: [
        consumerInvoice({
          status: "CREDIT_NOTED",
          creditNotes: [{ number: "CN/26-27/000007", commercial: false }],
        }),
      ],
    });
    renderPage();
    const table = await screen.findByRole("table");
    expect(headersOf(table)).toEqual(INVOICE_COLUMNS);
    const row = within(table);
    for (const amount of [
      "₹1,000.00",
      "₹90.00",
      "₹91.00",
      "₹0.00",
      "₹1,181.00",
    ]) {
      expect(row.getByText(amount)).toBeTruthy();
    }
    expect(
      row.getByRole("link", { name: "FAM/26-27/000041" }).getAttribute("href"),
    ).toBe("/dashboard/admin/payments/pay-1");
    expect(
      row.getByRole("link", { name: /Asha Rao/ }).getAttribute("href"),
    ).toBe("/dashboard/admin/users/user-1");
    expect(row.getByRole("link", { name: "Career coaching" })).toBeTruthy();
    const pdf = row.getByRole("link", {
      name: "Download PDF for FAM/26-27/000041",
    });
    expect(pdf.getAttribute("href")).toBe("/api/payments/pay-1/invoice/pdf");
  });

  it("names the credit note that reversed an invoice, with the statute only in its title", async () => {
    serve({
      consumer: [
        consumerInvoice({
          status: "CREDIT_NOTED",
          creditNotes: [
            { number: "CN/26-27/000007", commercial: false },
            { number: "CN/26-27/000009", commercial: true },
          ],
        }),
      ],
    });
    renderPage();
    const table = within(await screen.findByRole("table"));
    expect(table.getByText(/Reversed by credit notes/).textContent).toBe(
      "Reversed by credit notes CN/26-27/000007, CN/26-27/000009",
    );
    expect(table.getByText("CN/26-27/000007").getAttribute("title")).toBe(
      "Tax reversed under section 34 of the CGST Act",
    );
    expect(table.getByText("CN/26-27/000009").getAttribute("title")).toBe(
      "Raised after the tax-reversal cutoff, so no tax was reversed",
    );
    expect(pageText()).not.toMatch(/s\.\s?34|\bCN:/);
  });

  it("has no tiles and no word an operator should not read", async () => {
    serve({ consumer: [consumerInvoice()] });
    renderPage();
    await screen.findByRole("table");
    expect(pageText()).not.toMatch(
      /Total B2C Invoices|Gross Invoiced|Taxable Supply|Credit Noted|consultant|consultee/i,
    );
  });

  it("sends the status, month, search and page the address holds", async () => {
    serve();
    renderPage("?status=CREDIT_NOTED&month=2026-10&q=asha&page=2");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0].url)).toEqual({
      scope: "b2c",
      status: "CREDIT_NOTED",
      month: "2026-10",
      q: "asha",
      page: "2",
      limit: "20",
    });
  });

  it("drops a month that is not one and a status the tab does not list", async () => {
    serve();
    renderPage("?status=PAID&month=2026-13");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0].url)).toEqual({
      scope: "b2c",
      page: "1",
      limit: "20",
    });
  });

  it("writes a picked month and status to the address", async () => {
    serve();
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    fireEvent.change(screen.getByLabelText("Month"), {
      target: { value: "2026-09" },
    });
    expect(window.location.search).toBe("?month=2026-09");
    const status = screen.getByLabelText("Status");
    expect(
      within(status)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["All statuses", "Issued", "Credit note issued"]);
    fireEvent.change(status, { target: { value: "CREDIT_NOTED" } });
    expect(window.location.search).toBe("?month=2026-09&status=CREDIT_NOTED");
  });

  it("exports the filters the list sends, without its paging", async () => {
    serve({ consumer: [consumerInvoice()] });
    renderPage("?month=2026-10&q=asha&page=3");
    await screen.findByRole("table");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    });
    const exported = requests.find((r) => r.url.includes("format=csv"));
    expect(paramsOf(exported?.url ?? "")).toEqual({
      scope: "b2c",
      month: "2026-10",
      q: "asha",
      format: "csv",
    });
  });
});

describe("B2B tab", () => {
  it("is the same table with the buyer's GSTIN, and a draft says it is not issued", async () => {
    serve({
      org: [
        orgInvoice(),
        orgInvoice({
          id: "inv-o2",
          invoiceNumber: "ACME-2026-002",
          status: "DRAFT",
          issuedAt: null,
          gstin: null,
          pdfUrl: null,
        }),
      ],
    });
    renderPage("?tab=b2b");
    const table = await screen.findByRole("table");
    expect(headersOf(table)).toEqual(ORG_INVOICE_COLUMNS);
    const rows = within(table);
    expect(rows.getByText("29ABCDE1234F1Z5")).toBeTruthy();
    expect(rows.getByText("No GSTIN")).toBeTruthy();
    expect(rows.getByText("Created, not issued")).toBeTruthy();
    expect(rows.getAllByText("₹5,900.00")).toHaveLength(2);
    expect(
      rows
        .getAllByRole("link", { name: "Acme Learning" })[0]
        .getAttribute("href"),
    ).toBe("/dashboard/admin/organizations/org-1");
    // Only the issued invoice has a document.
    expect(rows.getAllByRole("link", { name: /Download PDF/ })).toHaveLength(1);
    expect(pageText()).not.toMatch(
      /Total B2B Invoices|Issued \(Pending\)|consultant/i,
    );
  });

  it("shows what each invoice still owes after its total, and a dash when nothing is owed", async () => {
    serve({
      org: [
        orgInvoice(),
        orgInvoice({
          id: "inv-o2",
          invoiceNumber: "ACME-2026-002",
          status: "PAID",
          paidAt: "2026-10-20T06:30:00.000Z",
          outstandingPaise: 0,
        }),
        // A draft is not owed yet, whatever its total.
        orgInvoice({
          id: "inv-o3",
          invoiceNumber: "ACME-2026-003",
          status: "DRAFT",
        }),
      ],
    });
    renderPage("?tab=b2b");
    const table = await screen.findByRole("table");
    const at = ORG_INVOICE_COLUMNS.indexOf("Outstanding");
    expect(ORG_INVOICE_COLUMNS[at - 1]).toBe("Total");
    const owed = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getAllByRole("cell")[at].textContent);
    expect(owed).toEqual(["₹2,400.00", "—", "—"]);
  });

  it("says how many invoices are overdue and links to the list filtered to them", async () => {
    serve({ org: [orgInvoice()], overdueCount: 3 });
    renderPage("?tab=b2b&month=2026-10");
    expect(await screen.findByText(/3 invoices are overdue\./)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Show overdue" }).getAttribute("href"),
    ).toBe("/dashboard/admin/invoices?tab=b2b&status=OVERDUE");
  });

  it("counts one overdue invoice in the singular, and says nothing when none is", async () => {
    serve({ org: [orgInvoice()], overdueCount: 1 });
    const one = renderPage("?tab=b2b");
    expect(await screen.findByText(/1 invoice is overdue\./)).toBeTruthy();
    one.unmount();

    serve({ org: [orgInvoice({ status: "PAID" })], overdueCount: 0 });
    renderPage("?tab=b2b");
    await screen.findByRole("table");
    expect(screen.queryByText(/overdue\./)).toBeNull();
    expect(screen.queryByRole("link", { name: "Show overdue" })).toBeNull();
  });

  it("sends the overdue filter the Overdue line links to", async () => {
    serve();
    renderPage("?tab=b2b&status=OVERDUE");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0].url)).toEqual({
      scope: "b2b",
      status: "OVERDUE",
      page: "1",
      limit: "20",
    });
  });
});

describe("GST register tab", () => {
  it("holds the monthly register download, described in one sentence", async () => {
    serve();
    renderPage("?tab=gst-register");
    expect(
      await screen.findByText("GST outward-supplies register"),
    ).toBeTruthy();
    const description = screen.getByText(/^Every tax invoice and credit note/);
    // One sentence: its only full stop is the last character.
    expect(description.textContent?.indexOf(".")).toBe(
      (description.textContent?.length ?? 0) - 1,
    );
    expect(
      screen.getByRole("button", { name: /Download register/ }),
    ).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Period (IST month)"), {
      target: { value: "2026-10" },
    });
    expect(
      screen
        .getByRole("link", { name: /Download register/ })
        .getAttribute("href"),
    ).toBe("/api/admin/compliance/gst-register?period=2026-10");
    // The tab reads no list of its own.
    expect(requests).toHaveLength(0);
  });

  it("is gone from the Compliance page", async () => {
    serve();
    window.history.replaceState(null, "", "/dashboard/admin/compliance");
    render(withQuery(<CompliancePageClient />));
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(tabNames()).not.toContain("GST register");
    expect(pageText()).not.toMatch(/GST/);
  });
});

describe("TDS tab", () => {
  const TDS = "?tab=tds&fy=2026-27&quarter=2";

  it("leads with the quarters waiting to be filed, then the picked quarter's deductees", async () => {
    serve();
    renderPage(TDS);
    const table = await screen.findByRole("table");
    expect(headersOf(table)).toEqual([
      "Deductee",
      "PAN",
      "Section",
      "Gross credited",
      "TDS withheld",
      "Challan",
      "Certificate",
      "Filing",
    ]);
    const row = within(table);
    for (const cell of [
      "XXXXXX234F",
      "Verified",
      "194O",
      "₹40,000.00",
      "₹350.00",
      "0510308/00042",
      "Not filed",
    ]) {
      expect(row.getByText(cell)).toBeTruthy();
    }
    expect(
      row.getByRole("link", { name: /Asha Rao/ }).getAttribute("href"),
    ).toBe("/dashboard/admin/users/user-a");

    const due = screen.getByRole("heading", { name: "Not yet filed" });
    // What is due comes before the quarter's table.
    expect(
      due.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("FY 2026-27 Q2 (Jul–Sep)")).toBeTruthy();
    expect(
      screen.getByText(/₹500\.00 withheld in 3 records not filed/),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /1 deductee · ₹40,000\.00 credited · ₹350\.00 withheld · 1 record not filed/,
      ),
    ).toBeTruthy();

    expect(paramsOf(requestsTo("/api/admin/tds?view=quarter")[0].url)).toEqual({
      view: "quarter",
      fy: "2026-27",
      quarter: "2",
      page: "1",
      pageSize: "20",
    });
  });

  it("says how many deductees it shows when the quarter holds more than one read takes", async () => {
    serve({ cappedDeductees: 4980 });
    renderPage(TDS);
    await screen.findByRole("table");
    expect(
      screen.getByText(
        "Showing the first 4,980 deductees of this quarter. Search covers only these.",
      ),
    ).toBeTruthy();
  });

  it("says nothing of the kind for a quarter it read whole", async () => {
    serve();
    renderPage(TDS);
    await screen.findByRole("table");
    expect(pageText()).not.toMatch(/Showing the first/);
  });

  it("names no statute section in a heading, shows no tile, and never says Consultant", async () => {
    serve();
    renderPage(TDS);
    await screen.findByRole("table");
    expect(
      screen.getAllByRole("heading").map((heading) => heading.textContent),
    ).toEqual(["Invoices & tax", "Not yet filed"]);
    expect(pageText()).not.toMatch(
      /Section 194|194J|TDS Management|Total TDS Deducted|Unfiled Records|consultant/i,
    );
  });

  it("keeps every action: record a filing, export the quarter, export the year", async () => {
    serve();
    renderPage(TDS);
    await screen.findByRole("table");
    // One on the quarter waiting to be filed, one on the picked quarter.
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: "Record filing" }),
      ).toHaveLength(2),
    );
    expect(screen.getByRole("button", { name: /Export CSV/ })).toBeTruthy();
    const year = screen.getByRole("button", { name: /Export year summary/ });
    await waitFor(() => expect(year).not.toBeDisabled());

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    });
    const exported = requests.find((r) => r.url.includes("format=csv"));
    expect(paramsOf(exported?.url ?? "")).toEqual({
      view: "quarter",
      fy: "2026-27",
      quarter: "2",
      format: "csv",
    });
  });

  it("records a filing through the same route, with the same body", async () => {
    serve();
    renderPage(TDS);
    const [record] = await screen.findAllByRole("button", {
      name: "Record filing",
    });
    fireEvent.click(record);
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByText("Record Form 26Q (Form 140) filing for FY 2026-27 Q2"),
    ).toBeTruthy();

    // A reason is required before anything is sent.
    fireEvent.click(dialog.getByRole("button", { name: "Save filing" }));
    expect(dialog.getByRole("alert").textContent).toMatch(/reason/i);
    expect(requests.some((r) => r.init?.method === "POST")).toBe(false);

    // The export the filing is for, in India time.
    await dialog.findByText(
      /Marks the 3 records in the return export of 5 Oct 2026, 7:25 am IST/,
    );
    fireEvent.change(dialog.getByLabelText("Acknowledgement number"), {
      target: { value: " ACK-77 " },
    });
    fireEvent.change(dialog.getByLabelText("Reason"), {
      target: { value: "Filed the return on TRACES" },
    });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Save filing" }));
    });
    const [post] = requests.filter((r) => r.init?.method === "POST");
    expect(post.url).toBe("/api/admin/tds");
    const body = JSON.parse(String(post.init?.body));
    // The route's own schema, which refuses a key it does not take.
    expect(
      z
        .object({ ...tdsFilingShape, reason: z.string() })
        .strict()
        .safeParse(body).success,
    ).toBe(true);
    expect(body).toEqual({
      financialYear: "2026-27",
      quarter: 2,
      filingDate: istDateKey(new Date()),
      ackNumber: "ACK-77",
      isReportedInForm26Q: true,
      exportedAt: "2026-10-05T01:55:00.000Z",
      reason: "Filed the return on TRACES",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("records no filing for a quarter that has no return export", async () => {
    serve({ returnExport: null });
    renderPage(TDS);
    const [record] = await screen.findAllByRole("button", {
      name: "Record filing",
    });
    fireEvent.click(record);
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByText(/has no return export yet/);
    fireEvent.change(dialog.getByLabelText("Reason"), {
      target: { value: "Filed the return on TRACES" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Save filing" }));
    expect(dialog.getByRole("alert").textContent).toMatch(/no return export/);
    expect(requests.some((r) => r.init?.method === "POST")).toBe(false);
  });

  it("opens a waiting quarter from its row", async () => {
    serve({
      due: [
        {
          financialYear: "2025-26",
          quarter: 4,
          tdsPaise: 20_000,
          recordCount: 1,
        },
      ],
    });
    renderPage(`${TDS}&q=asha`);
    await screen.findByRole("table");
    expect(screen.getByText("FY 2025-26 Q4 (Jan–Mar)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View quarter" }));
    expect(window.location.search).toBe("?tab=tds&fy=2025-26&quarter=4");
  });

  it("says so when no closed quarter is waiting", async () => {
    serve({ due: [] });
    renderPage(TDS);
    expect(
      await screen.findByText("No closed quarter is waiting to be filed."),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Not yet filed" })).toBeNull();
  });

  it("offers no filing action outside the admin tree", async () => {
    mockBasePath = "/dashboard/staff";
    serve();
    renderPage(TDS);
    await screen.findByRole("table");
    await screen.findByText(/1 record not filed/);
    expect(screen.queryByRole("button", { name: "Record filing" })).toBeNull();
    expect(screen.getByRole("button", { name: "View quarter" })).toBeTruthy();
  });
});
