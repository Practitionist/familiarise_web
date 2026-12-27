/**
 * @vitest-environment jsdom
 */

/**
 * A money tab whose read fails says so; it never shows an empty queue, a
 * stale page or a silent export. A filter change drops the old page instead
 * of keeping its rows, total and row actions on screen.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockCapability = vi.hoisted(() => ({
  tree: "admin",
  basePath: "/dashboard/admin",
  role: "ADMIN",
  can: () => true,
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({ useBackofficeCapability: () => mockCapability }),
);
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("next/navigation", () => ({
  // A test that sets the address is read from it; the rest read an empty one.
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/dashboard/admin/system-jobs",
}));

import { AuditTab } from "../../components/dashboard/backoffice/money/AuditTab";
import { IncidentsTab } from "../../components/dashboard/backoffice/system-health/IncidentsTab";
import { collectExpertPages } from "../../components/dashboard/backoffice/tds/year-summary-export";
import { keepPreviousPageOnly } from "../../components/dashboard/shared/paged-list-filters";

const failing = () =>
  vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });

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

it("reads every year-summary page by the page size the server answered, and stops at an empty page", async () => {
  const pages = [
    { experts: [{ id: 1 }, { id: 2 }], total: 9, pageSize: 2 },
    { experts: [{ id: 3 }], total: 9, pageSize: 2 },
    { experts: [], total: 9, pageSize: 2 },
  ];
  const read = vi.fn(async (page: number) => pages[page - 1]);
  const rows = await collectExpertPages(read);
  expect(rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  expect(read).toHaveBeenCalledTimes(3);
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
