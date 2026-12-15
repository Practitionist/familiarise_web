/**
 * @jest-environment jsdom
 */

/**
 * A money tab whose read fails says so; it never shows an empty queue, a
 * stale page or a silent export. A filter change drops the old page instead
 * of keeping its rows, total and row actions on screen.
 */

import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockCapability = {
  tree: "admin",
  basePath: "/dashboard/admin",
  role: "ADMIN",
  can: () => true,
};
jest.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({ useBackofficeCapability: () => mockCapability }),
);
const mockToast = jest.fn();
jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  // A test that sets the address is read from it; the rest read an empty one.
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => "/dashboard/admin/system-jobs",
}));

import { ApprovalsTab } from "../../components/dashboard/backoffice/payouts/ApprovalsTab";
import { AuditTab } from "../../components/dashboard/backoffice/money/AuditTab";
import { IncidentsTab } from "../../components/dashboard/backoffice/system-health/IncidentsTab";
import { TdsTab } from "../../components/dashboard/backoffice/tds/TdsTab";
import { collectConsultantPages } from "../../components/dashboard/backoffice/tds/year-summary-export";
import { keepPreviousPageOnly } from "../../components/dashboard/shared/paged-list-filters";

const failing = () =>
  jest.fn().mockResolvedValue({ ok: false, json: async () => ({}) });

function renderWithQuery(ui: React.ReactElement) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );
}

/** The alert block that holds the given title. */
function alertWith(title: string): HTMLElement {
  const el = screen.getByText(title).closest('[role="alert"]');
  if (!(el instanceof HTMLElement)) throw new Error(`no alert holds ${title}`);
  return el;
}

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  mockToast.mockReset();
});

it("Approvals says a failed load failed, not that nothing waits", async () => {
  global.fetch = failing();
  renderWithQuery(<ApprovalsTab viewerId="admin-1" />);
  expect(await screen.findByText("Approvals could not load.")).toBeTruthy();
  expect(screen.queryByText("Nothing here.")).toBeNull();
});

it("Audit says a failed load failed, not that nothing matches", async () => {
  global.fetch = failing();
  renderWithQuery(
    <AuditTab
      initial={{
        rows: [],
        total: 0,
        page: 1,
        pageSize: 50,
        fetchedAt: new Date().toISOString(),
      }}
      // The server read other filters than the address holds, so its page does not stand in.
      initialFilters={{ action: "refund.issue" }}
      options={{ actions: ["refund.issue"], targetKinds: ["Payment"] }}
      operators={[]}
    />,
  );
  await screen.findByText("We couldn't load this");
  const alert = alertWith("We couldn't load this");
  expect(within(alert).getByRole("button", { name: /Try again/ })).toBeTruthy();
  expect(screen.queryByText("No actions recorded yet")).toBeNull();
  expect(screen.queryByText("Nothing matches these filters")).toBeNull();
});

it("Incidents says a failed load failed, not that nothing happened", async () => {
  global.fetch = failing();
  renderWithQuery(<IncidentsTab canDeclare={false} />);
  expect(await screen.findByText("Incidents could not load.")).toBeTruthy();
  expect(screen.queryByText("No incident has been declared.")).toBeNull();
});

/** A page of the quarter view as the route sends it. */
const quarterPage = (rows: unknown[] = []) => ({
  financialYear: "2026-27",
  quarter: 1,
  rows,
  total: rows.length,
  page: 1,
  pageSize: 20,
  cappedDeductees: null,
});

const quarterOne = {
  financialYear: "2026-27",
  quarter: 1,
  totalConsultants: 1,
  totalAmountCredited: 5_000_000,
  totalTDSDeducted: 50_000,
  totalRecords: 3,
  unfiledRecords: 3,
};

/** Serves the TDS tab's four reads; `answer` returns a body, or null for a failed read. */
function serveTds(answer: {
  summary?: () => unknown;
  quarter?: () => unknown;
  yearPage?: () => unknown;
}) {
  const body = (url: string): unknown => {
    if (url.includes("view=consultants"))
      return (answer.yearPage ?? (() => null))();
    if (url.includes("view=quarter")) {
      return (answer.quarter ?? (() => quarterPage()))();
    }
    if (url.includes("view=due")) return { quarters: [] };
    return (
      answer.summary ??
      (() => ({ financialYear: "2026-27", quarters: [quarterOne] }))
    )();
  };
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const answered = body(String(input));
    return { ok: answered !== null, json: async () => answered ?? {} };
  }) as unknown as typeof fetch;
}

describe("TDS", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "?tab=tds&fy=2026-27&quarter=1");
  });
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("reads every year-summary page by the page size the server answered, and stops at an empty page", async () => {
    const pages = [
      { consultants: [{ id: 1 }, { id: 2 }], total: 9, pageSize: 2 },
      { consultants: [{ id: 3 }], total: 9, pageSize: 2 },
      { consultants: [], total: 9, pageSize: 2 },
    ];
    const read = jest.fn(async (page: number) => pages[page - 1]);
    const rows = await collectConsultantPages(read);
    expect(rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("tells the operator when a year-summary page fails", async () => {
    serveTds({ yearPage: () => null });
    renderWithQuery(<TdsTab />);
    const button = await screen.findByRole("button", {
      name: /Export year summary/,
    });
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "destructive" }),
      ),
    );
  });

  it("says the quarter's totals failed, never ₹0.00 or Filed", async () => {
    let summaryOk = false;
    serveTds({
      summary: () =>
        summaryOk ? { financialYear: "2026-27", quarters: [quarterOne] } : null,
    });
    renderWithQuery(<TdsTab />);
    expect(
      await screen.findByText("Couldn't load the quarter's totals"),
    ).toBeTruthy();
    expect(screen.queryByText(/Filed/)).toBeNull();
    expect(screen.queryByText(/₹0\.00/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Record filing" })).toBeNull();

    summaryOk = true;
    fireEvent.click(
      within(alertWith("Couldn't load the quarter's totals")).getByRole(
        "button",
        { name: /Try again/ },
      ),
    );
    expect(await screen.findByText(/3 records not filed/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Record filing" })).toBeTruthy();
    expect(screen.queryByText("Couldn't load the quarter's totals")).toBeNull();
  });

  it("a failed read of the quarter's deductees offers Try again, which reads it again", async () => {
    let quarterOk = false;
    serveTds({ quarter: () => (quarterOk ? quarterPage() : null) });
    renderWithQuery(<TdsTab />);
    await screen.findByText("We couldn't load this");
    const alert = alertWith("We couldn't load this");
    expect(screen.queryByText(/No TDS was withheld/)).toBeNull();

    quarterOk = true;
    fireEvent.click(within(alert).getByRole("button", { name: /Try again/ }));
    expect(await screen.findByText(/No TDS was withheld/)).toBeTruthy();
    expect(screen.queryByText("We couldn't load this")).toBeNull();
  });
});

describe("keepPreviousPageOnly", () => {
  const prev = { rows: ["old"] };
  it("keeps the previous rows while only the page changes", () => {
    const keep = keepPreviousPageOnly(["payments", 2, "PENDING"], 1);
    expect(keep(prev, { queryKey: ["payments", 1, "PENDING"] })).toBe(prev);
  });
  it("drops them when a filter changes", () => {
    const keep = keepPreviousPageOnly(["payments", 1, "FAILED"], 1);
    expect(
      keep(prev, { queryKey: ["payments", 1, "PENDING"] }),
    ).toBeUndefined();
    expect(keep(prev, undefined)).toBeUndefined();
  });
});
