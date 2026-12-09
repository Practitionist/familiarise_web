/**
 * The self-serve help figures sit on Metrics as one block, in plain words, and
 * only for a viewer the server says may read them.
 */
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import StaffMetricsPage from "../../app/dashboard/(backoffice)/[tree]/metrics/MetricsPageClient";

const originalFetch = global.fetch;
const mockFetch = jest.fn();
const requested = () => mockFetch.mock.calls.map(([url]) => String(url));

function renderPage(showSelfServe?: boolean) {
  mockFetch.mockImplementation(async (url: string) => ({
    ok: true,
    json: async () => {
      if (url.startsWith("/api/admin/support/health"))
        return {
          data: {
            days: 30,
            resolved: 30,
            escalated: 10,
            deflectionRate: 75,
            recontactRate7d: 12.5,
          },
        };
      if (url === "/api/staff/metrics")
        return {
          supportMetrics: {
            ticketsResolvedToday: 0,
            ticketsResolvedThisWeek: 0,
            ticketsResolvedThisMonth: 0,
            openTickets: 0,
            avgResponseTimeHours: 0,
          },
          userMetrics: { usersHelpedThisWeek: 0, activeUsers: 0 },
          platformMetrics: { totalAppointments: 0, pendingPayments: 0 },
          platformTotals: null,
        };
      return { openCases: 0, slaBreaches: 0, windowDays: 7 };
    },
  }));
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <StaffMetricsPage showSelfServe={showSelfServe} />
    </QueryClientProvider>,
  );
}

beforeEach(() => mockFetch.mockReset());
afterEach(() => {
  global.fetch = originalFetch;
});

it("shows the three self-serve figures in plain words", async () => {
  renderPage(true);
  expect(
    await screen.findByText("Self-serve help, last 30 days"),
  ).toBeInTheDocument();
  expect(await screen.findByText("75%")).toBeInTheDocument();
  expect(screen.getByText("Solved without staff")).toBeInTheDocument();
  expect(screen.getByText("30 of 40 help flows")).toBeInTheDocument();
  expect(screen.getByText("Passed to staff")).toBeInTheDocument();
  expect(screen.getByText("Came back within 7 days")).toBeInTheDocument();
  expect(screen.getByText("12.5%")).toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/deflection|re-contact guard/i);
});

it("neither shows nor requests them for a viewer who may not read them", async () => {
  renderPage();
  await screen.findByText("Platform totals could not be loaded.");
  expect(screen.queryByText(/Self-serve help/)).not.toBeInTheDocument();
  expect(requested().some((url) => url.includes("/support/health"))).toBe(
    false,
  );
});
