/**
 * @vitest-environment jsdom
 */

// Org Billing: every date reads in one zone (invoice dates in IST, moments in
// the profile zone the layout pins), so a UTC server, an IST browser and a Los
// Angeles laptop print one day for one instant; money tiles never share a
// phone-width row, so no amount is cut off.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/text-encoding";

// The reads reach payout setup, whose clawback notices load the email stack (unloadable in jsdom).
vi.mock("@/lib/payments/payouts/clawback-notifications", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).clawbackNoticesModule(),
);
vi.mock("../../lib/prisma", () => {
  // One posting at 23:33 UTC on 19 Oct: 20 Oct in India.
  const posting = {
    id: "entry-late",
    direction: "CREDIT",
    amountPaise: BigInt(118_000),
    createdAt: new Date("2026-10-19T23:33:00.000Z"),
    transaction: {
      kind: "INVOICE_PAYMENT",
      description: null,
      paymentId: null,
      invoiceId: null,
    },
  };
  return {
    __esModule: true,
    default: {
      $transaction: (reads: Promise<unknown>[]) => Promise.all(reads),
      ledgerAccount: { findUnique: async () => ({ id: "acct" }) },
      ledgerEntry: {
        groupBy: async () => [
          { direction: "CREDIT", _sum: { amountPaise: BigInt(118_000) } },
        ],
        count: async () => 1,
        findMany: async () => [posting],
      },
      payment: { findMany: async () => [] },
      organizationInvoice: { findMany: async () => [] },
    },
  };
});
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard/organization/org-1/billing",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useParams: () => ({ orgId: "org-1" }),
}));
vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => false, orgName: "Wipro Limited" }),
  useRequireOrgAccess: () => ({ allowed: true, isLoading: false }),
}));
vi.mock("../../lib/auth-client", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).signedOutAuthModule(),
);

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";

import { getOrgReceivables } from "@/lib/data/org-receivables";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";
import { AccruedUsagePanel } from "@/app/dashboard/organization/[orgId]/billing/AccruedUsagePanel";
import { InvoicesPanel } from "@/app/dashboard/organization/[orgId]/billing/InvoicesPanel";
import { InvoicePage } from "@/app/dashboard/organization/[orgId]/billing/invoices/[invoiceId]/InvoicePage";
import { LicensePanel } from "@/app/dashboard/organization/[orgId]/billing/LicensePanel";
import type { BillingSummary } from "@/app/dashboard/organization/[orgId]/billing/billing-api";

const PROFILE_ZONE = "Asia/Kolkata";

/** Locale date APIs print in `zone`, as they would in a runtime set to it. */
function runtimeZone(zone: string) {
  const original = Date.prototype.toLocaleDateString;
  return vi
    .spyOn(Date.prototype, "toLocaleDateString")
    .mockImplementation(function (this: Date, locales, options) {
      return original.call(this, locales, { timeZone: zone, ...options });
    });
}

async function usagePanel() {
  const receivables = JSON.parse(
    JSON.stringify(await getOrgReceivables("org-1", "OWNER")),
  );
  return (
    <DisplayZoneProvider zone={PROFILE_ZONE}>
      <AccruedUsagePanel receivables={receivables} />
    </DisplayZoneProvider>
  );
}

beforeEach(() => {
  // The invoice page's dialogs are sheets on a phone; jsdom has no media queries.
  window.matchMedia = vi.fn().mockImplementation(function (query: string) {
    return {
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("hydrates the Activity date a UTC server printed in an IST browser", async () => {
  const page = await usagePanel();
  const container = document.createElement("div");
  runtimeZone("UTC");
  container.innerHTML = renderToString(page);
  document.body.appendChild(container);
  vi.restoreAllMocks();

  runtimeZone(PROFILE_ZONE);
  const errors: unknown[] = [];
  vi.spyOn(console, "error").mockImplementation((e) => errors.push(e));
  await act(async () => {
    hydrateRoot(container, page, {
      onRecoverableError: (error) => errors.push(error),
    });
  });
  const printed = container.textContent;
  container.remove();
  expect(errors).toEqual([]);
  expect(printed).toContain("20 October 2026");
});

// 23:33 UTC on 19 Oct is 20 Oct in India and still 19 Oct in Los Angeles.
const LATE_UTC = "2026-10-19T23:33:00.000Z";

const summary: BillingSummary = {
  walletFrozen: false,
  dunningSuspended: false,
  unusedCreditPaise: 0,
  fundingSource: "INVOICE",
  monthToDate: { net: 0, paymentCount: 0 },
  outstanding: { amount: 118_000, invoiceCount: 1 },
  nextToPay: null,
  creditLimitPaise: null,
  creditUsedPaise: null,
  pendingCharges: null,
  walletLeftPaise: 0,
  walletHeldPaise: 0,
  walletPracticePaise: 0,
  disputePause: null,
  memberPaid: false,
  invoiceAddressProblem: null,
  licenseContract: null,
};

const wrap = (page: ReactNode) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    <DisplayZoneProvider zone={PROFILE_ZONE}>{page}</DisplayZoneProvider>
  </QueryClientProvider>
);

const invoicesPanel = () =>
  wrap(<InvoicesPanel orgId="org-1" summary={summary} canPay={false} />);

describe("one instant prints one day in a Los Angeles browser", () => {
  it("in the invoice list and on the invoice's page", async () => {
    runtimeZone("America/Los_Angeles");
    const invoice = {
      id: "inv-1",
      invoiceNumber: "FAM-ORG-0001",
      totalPaise: 118_000,
      outstandingPaise: 118_000,
      status: "ISSUED",
      issuedAt: LATE_UTC,
      dueDate: LATE_UTC,
      paidAt: null,
    };
    global.fetch = vi.fn(async function (url: string) {
      return {
        ok: true,
        status: 200,
        json: async () =>
          url.endsWith("/inv-1")
            ? {
                invoice: {
                  ...invoice,
                  subtotalPaise: 100_000,
                  igstPaise: 18_000,
                  cgstPaise: 0,
                  sgstPaise: 0,
                  lineGroups: [],
                  contractTerm: null,
                  creditNotes: [],
                },
              }
            : {
                data: [invoice],
                meta: { total: 1, page: 1, perPage: 20, years: [2026] },
              },
      };
    }) as unknown as typeof fetch;

    const list = render(invoicesPanel());
    expect(
      (await screen.findByText(/due 20 October/)).textContent,
    ).not.toContain("19 October");
    list.unmount();

    render(wrap(<InvoicePage orgId="org-1" invoiceId="inv-1" />));
    expect(await screen.findByText("Sent 20 October 2026")).toBeTruthy();
    expect(screen.getByText("Due 20 October 2026")).toBeTruthy();
    expect(document.body.textContent).not.toContain("19 October");
  });

  it("on the licence terms", () => {
    runtimeZone("America/Los_Angeles");
    render(
      wrap(
        <LicensePanel
          contract={{
            id: "contract-1",
            effectiveTo: null,
            autoRenew: true,
            subscription: {
              model: "FLAT_FEE",
              cycle: "ANNUAL",
              flatFeePaise: 1_000_000,
              currentCycleStart: LATE_UTC,
              currentCycleEnd: LATE_UTC,
              nextInvoiceAt: LATE_UTC,
            },
          }}
        />,
      ),
    );
    expect(screen.getByText("20 October 2026 to 20 October 2026")).toBeTruthy();
    expect(screen.getByText("20 October 2026")).toBeTruthy();
  });
});

it("a question about a draft says which draft, and keeps its id once it is sent and numbered", async () => {
  const asked: { title: string; description: string }[] = [];
  const invoice = {
    id: "inv-9",
    invoiceNumber: "DRAFT_0A1B2C3D4E",
    status: "DRAFT",
    totalPaise: 118_000,
    outstandingPaise: 118_000,
    subtotalPaise: 100_000,
    igstPaise: 18_000,
    cgstPaise: 0,
    sgstPaise: 0,
    issuedAt: null,
    dueDate: LATE_UTC,
    paidAt: null,
    lineGroups: [],
    contractTerm: null,
    creditNotes: [],
  };
  global.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") asked.push(JSON.parse(String(init.body)));
    return {
      ok: true,
      status: 200,
      json: async () =>
        init?.method === "POST"
          ? { data: { id: "case-1", referenceNumber: "1042" } }
          : { invoice },
    };
  }) as unknown as typeof fetch;
  render(wrap(<InvoicePage orgId="org-1" invoiceId="inv-9" />));
  await screen.findByText("Total");
  fireEvent.click(screen.getByRole("button", { name: /Ask/ }));
  fireEvent.change(await screen.findByLabelText("What looks wrong?"), {
    target: { value: "Why is this amount wrong?" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(asked).toHaveLength(1));
  expect(asked[0].title).toContain("the draft invoice of ₹1,180");
  expect(asked[0].description).toBe(
    "What looks wrong?\nWhy is this amount wrong?\n\nInvoice id: inv-9",
  );
});

describe("credit of an earlier invoice on the invoice's page", () => {
  const use = (invoiceNumber: string, amountPaise: number) => ({
    invoiceId: `id-${invoiceNumber}`,
    invoiceNumber,
    amountPaise,
  });
  async function openInvoice(over: object) {
    const invoice = {
      id: "inv-7",
      invoiceNumber: "ACME-0007",
      status: "ISSUED",
      totalPaise: 5_000_000,
      outstandingPaise: 3_820_000,
      subtotalPaise: 4_237_288,
      igstPaise: 762_712,
      cgstPaise: 0,
      sgstPaise: 0,
      issuedAt: LATE_UTC,
      dueDate: LATE_UTC,
      paidAt: null,
      lineGroups: [],
      contractTerm: null,
      creditNotes: [],
      ...over,
    };
    global.fetch = vi.fn(async function () {
      return { ok: true, status: 200, json: async () => ({ invoice }) };
    }) as unknown as typeof fetch;
    render(wrap(<InvoicePage orgId="org-1" invoiceId="inv-7" />));
    await screen.findByText("Total");
    return [...document.querySelectorAll("dl > div")].map(
      (row) => row.textContent,
    );
  }

  it("is a line under the total, naming the invoice it came from", async () => {
    const lines = await openInvoice({
      creditTaken: [use("ACME-0001", 1_180_000)],
    });
    const total = lines.indexOf("Total₹50,000.00");
    expect(lines.slice(total, total + 3)).toEqual([
      "Total₹50,000.00",
      "Credit from earlier invoices−₹11,800.00 from invoice ACME-0001",
      "To pay₹38,200.00",
    ]);
    expect(
      screen.getByRole("link", { name: "invoice ACME-0001" }),
    ).toHaveProperty("href", expect.stringContaining("/id-ACME-0001"));
  });

  it("one its credit notes settled reads so, with ₹0.00 received", async () => {
    const lines = await openInvoice({
      status: "PAID",
      paidAt: LATE_UTC,
      outstandingPaise: 0,
      settledByCreditNote: true,
      receivedPaise: 0,
    });
    expect(lines).toContain("Received₹0.00");
    expect(screen.getByText("Settled by credit note")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\bPaid\b/);
  });

  it("is owed again on an invoice that is due again after lending it", async () => {
    const lines = await openInvoice({
      outstandingPaise: 6_180_000,
      creditGiven: [use("ACME-0009", 1_180_000)],
    });
    expect(lines).toContain(
      "Credit already used+₹11,800.00 on invoice ACME-0009",
    );
    expect(lines).toContain("To pay₹61,800.00");
  });

  it("says when it was sent back by bank transfer, on a paid invoice too", async () => {
    const lines = await openInvoice({
      status: "PAID",
      creditSent: [
        { amountPaise: 180_000, reference: "UTR123456", sentOn: "2026-12-28" },
        { amountPaise: 500_000, reference: "UTR123457", sentOn: "2026-12-29" },
      ],
    });
    expect(lines).toContain(
      "Credit sent back by bank transfer₹1,800.00 on 28 December 2026, reference UTR123456₹5,000.00 on 29 December 2026, reference UTR123457",
    );
  });
});

describe("money figures at phone width", () => {
  /** The columns the figures sit in from sm; a phone gets one, the grid's own default. */
  const columns = (label: string) =>
    (
      screen.getByText(label).closest(".grid")?.className.split(" ") ?? []
    ).filter((c) => /^(\w+:)?grid-cols-\d$/.test(c));

  it("stack one per row on the charges page", async () => {
    render(await usagePanel());
    expect(columns("Not paid yet")).toEqual(["sm:grid-cols-3"]);
  });

  it("stack one per row above the invoices", () => {
    render(invoicesPanel());
    expect(columns("To pay now")).toEqual(["sm:grid-cols-3"]);
  });
});
