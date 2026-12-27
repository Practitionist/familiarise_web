/**
 * The monthly grievance summary is a Compliance tab: four figures for one
 * India-time month and the month's cases as a CSV.
 */
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// The tab counts read the queues for the viewer's tree.
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/compliance",
  useSearchParams: () => new URLSearchParams("tab=grievances"),
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

import { CompliancePageClient } from "@/app/dashboard/(backoffice)/[tree]/compliance/CompliancePageClient";
import { operatorYearMonth } from "@/lib/time/operator-zone";

const originalFetch = global.fetch;
const mockFetch = vi.fn();

beforeAll(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  global.fetch = originalFetch;
});

function renderPage(cases: unknown[], legacyGrievances = 0) {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async function (url: string) {
    return {
      ok: true,
      json: async () =>
        String(url).startsWith("/api/admin/support/compliance-report")
          ? {
              data: {
                year: 2026,
                month: 12,
                received: 12,
                acknowledgedWithin24h: 11,
                resolvedWithinDeadline: 9,
                grievances: 2,
                appealed: 1,
                cases,
                legacyGrievances,
              },
            }
          : { data: [], total: 0, page: 1, pageSize: 20 },
    };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <CompliancePageClient />
    </QueryClientProvider>,
  );
}

it("opens from ?tab=grievances on this India-time month with the four figures", async () => {
  renderPage([
    {
      referenceNumber: "FAM-2026-000001",
      category: "GRIEVANCE",
      status: "RESOLVED",
      createdAt: "2026-12-01T10:00:00.000Z",
      acknowledgedAt: "2026-12-01T11:00:00.000Z",
      resolvedAt: "2026-12-02T10:00:00.000Z",
    },
  ]);
  expect(
    screen.getByRole("link", { name: "Complaints report" }),
  ).toHaveAttribute("aria-current", "page");
  const { year, month } = operatorYearMonth(new Date());
  await waitFor(() =>
    expect(mockFetch.mock.calls.map(([url]) => String(url))).toContain(
      `/api/admin/support/compliance-report?year=${year}&month=${month}`,
    ),
  );
  for (const [label, value] of [
    ["Received", "12"],
    ["Acknowledged within 24 hours", "11 of 12"],
    ["Resolved by the deadline", "9 of 12"],
    ["Appeals", "1"],
  ]) {
    const tile = (await screen.findByText(label)).closest("div");
    expect(tile).toHaveTextContent(value);
  }
  expect(
    screen.getByRole("button", { name: /Download the cases/ }),
  ).toBeEnabled();
  // The rules it answers to stay as a short caption, not running text.
  expect(
    screen.getByText(
      "IT Rules 2021, rule 3(2); Consumer Protection (E-Commerce) Rules 2020.",
    ),
  ).toBeInTheDocument();
});

it("has nothing to download for a month with no cases, and no old-form line when none is left", async () => {
  renderPage([]);
  await screen.findByText("Received");
  expect(
    screen.getByRole("button", { name: /Download the cases/ }),
  ).toBeDisabled();
  expect(screen.queryByText(/from the old form/)).toBeNull();
});

it("tells staff how many complaints from the old form are outside the queue", async () => {
  renderPage([], 2);
  expect(
    await screen.findByText(
      "2 complaints from the old form, not in the queue.",
    ),
  ).toBeInTheDocument();
});
