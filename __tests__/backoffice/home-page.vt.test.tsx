/**
 * @vitest-environment jsdom
 */

/**
 * Admin Home: a Find box, one linked tile per queue that holds work (or "All
 * caught up" and no tiles), and today's money on one line, from two requests.
 */

import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import AdminHomePageClient from "@/app/dashboard/(backoffice)/[tree]/home/AdminHomePageClient";
import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { OpenFindProvider } from "@/components/dashboard/FindDialog";
import { disputeDeadline } from "@/lib/backoffice/dispute-states";
import type { NavCounts } from "@/lib/backoffice/queues";
import type { TodayMoney } from "@/lib/backoffice/today-money-schema";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const TODAY: TodayMoney = {
  since: "2026-12-08T18:30:00.000Z",
  captured: { count: 9, amountPaise: 1_230_000 },
  refunded: { count: 1, amountPaise: 100_000 },
  disputesOpened: 0,
  payoutsSent: { count: 0, amountPaise: 0 },
};

const EMPTY = { count: 0, oldestAt: null };

const openFind = vi.fn();

function serve(counts: NavCounts) {
  global.fetch = vi.fn(async function (input: RequestInfo | URL) {
    return {
      ok: true,
      json: async () =>
        String(input).startsWith("/api/backoffice/nav-counts") ? counts : TODAY,
    };
  }) as unknown as typeof fetch;
}

const requested = () =>
  (global.fetch as Mock).mock.calls.map(([url]) => String(url));

function renderHome() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BackofficeCapabilityProvider
        value={{
          tree: "admin",
          basePath: "/dashboard/admin",
          role: "ADMIN",
          audience: "ADMIN",
        }}
        viewerId="admin-1"
      >
        <OpenFindProvider value={openFind}>
          <AdminHomePageClient />
        </OpenFindProvider>
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

const hrefOf = (name: RegExp) =>
  screen.getByRole("link", { name }).getAttribute("href");

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("is titled Home and loads from two requests: the queue detail and today's money", async () => {
  serve({ counts: {}, queues: {} });
  renderHome();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Home");
  await screen.findByText("All caught up");
  await screen.findByText("Captured");
  expect(requested().sort()).toEqual([
    "/api/admin/stats",
    "/api/backoffice/nav-counts?tree=admin&detail=1",
  ]);
});

it("shows one linked tile per queue that holds work, with the oldest item's age", async () => {
  serve({
    counts: { support: 4, moderation: 2 },
    queues: {
      support: { count: 4, oldestAt: "2026-12-01T00:00:00.000Z" },
      supportAtRisk: EMPTY,
      reports: EMPTY,
      productReports: { count: 2, oldestAt: "2026-12-02T00:00:00.000Z" },
      sessions: { count: 3, oldestAt: "2026-12-03T00:00:00.000Z" },
      payouts: EMPTY,
      heldReferrals: { count: 1, oldestAt: "2026-12-04T00:00:00.000Z" },
    },
  });
  renderHome();

  await screen.findByText("Sessions to decide");
  expect(hrefOf(/^Support/)).toBe("/dashboard/admin/support");
  expect(hrefOf(/Product reports/)).toBe(
    "/dashboard/admin/moderation?tab=products",
  );
  // The tile opens the tab that lists exactly the sessions it counts.
  expect(hrefOf(/Sessions to decide/)).toBe(
    "/dashboard/admin/appointments?tab=needs-decision",
  );
  expect(hrefOf(/Held referrals/)).toBe(
    "/dashboard/admin/referral-credits?tab=held",
  );
  expect(
    screen.getByRole("link", { name: /Sessions to decide/ }).textContent,
  ).toMatch(/3.*Oldest waiting/);
  // An empty queue has no tile, and nothing says "all caught up".
  expect(screen.queryByText("Reports")).toBeNull();
  expect(screen.queryByText("Payouts to approve")).toBeNull();
  expect(screen.queryByText("Support deadlines")).toBeNull();
  expect(screen.queryByText("All caught up")).toBeNull();
});

it("shows the system backlog as a tile that opens the Backlog tab", async () => {
  serve({
    counts: {},
    queues: { systemBacklog: { count: 7, oldestAt: null } },
  });
  renderHome();
  const tile = await screen.findByRole("link", { name: /System backlog/ });
  expect(tile.getAttribute("href")).toBe(
    "/dashboard/admin/system-jobs?tab=backlog",
  );
  expect(tile.textContent).toContain("7");
  expect(tile.textContent).not.toContain("Oldest waiting");
});

it("shows a dispute's respond-by date in place of its age while the date is ahead", async () => {
  vi.spyOn(Date, "now").mockReturnValue(
    new Date("2026-12-09T06:30:00.000Z").getTime(),
  );
  serve({
    counts: { disputes: 1 },
    queues: {
      disputes: {
        count: 1,
        oldestAt: "2026-12-01T00:00:00.000Z",
        respondBy: "2026-12-11T06:30:00.000Z",
      },
    },
  });
  renderHome();
  const tile = await screen.findByRole("link", { name: /Open disputes/ });
  expect(tile.getAttribute("href")).toBe("/dashboard/admin/money/disputes");
  expect(tile.textContent).toContain("Respond by 11 Dec 2026");
  expect(tile.textContent).not.toContain("Oldest waiting");
});

it("says how late a dispute response is, as the Disputes list does, once the date has passed", async () => {
  const now = new Date("2026-12-12T22:00:00.000Z").getTime();
  const respondBy = "2026-12-10T11:36:00.000Z";
  vi.spyOn(Date, "now").mockReturnValue(now);
  serve({
    counts: { disputes: 4 },
    queues: {
      disputes: {
        count: 4,
        oldestAt: "2026-10-29T00:00:00.000Z",
        respondBy,
      },
    },
  });
  renderHome();
  const tile = await screen.findByRole("link", { name: /Open disputes/ });
  // The same words the list's deadline cell shows for this dispute.
  const inList = disputeDeadline(
    { status: "NEEDS_RESPONSE", dueAt: respondBy },
    now,
  )?.text;
  expect(inList).toBe("Overdue by 3 days");
  expect(tile.textContent).toContain("Overdue by 3 days");
  expect(tile.textContent).not.toContain("Respond by");
  expect(tile.textContent).not.toContain("10 Dec 2026");
});

it("shows All caught up and no tiles when every queue is empty", async () => {
  serve({
    counts: { support: 0 },
    queues: { support: EMPTY, reports: EMPTY, disputes: EMPTY },
  });
  renderHome();
  await screen.findByText("All caught up");
  for (const label of ["Support", "Reports", "Open disputes"]) {
    expect(screen.queryByText(label)).toBeNull();
  }
});

it("puts today's money on one line, each figure a link to its list", async () => {
  serve({ counts: {}, queues: {} });
  renderHome();
  await screen.findByText("Captured");
  const links = screen
    .getAllByRole("link")
    .map((a) => [a.textContent, a.getAttribute("href")]);
  expect(links).toEqual([
    // `since` is 00:00 IST on 9 Dec: each link carries that day and the status its figure counts.
    [
      "₹12,300.00 (9)",
      "/dashboard/admin/money/payments?status=SUCCEEDED&from=2026-12-09&to=2026-12-09",
    ],
    [
      "₹1,000.00 (1)",
      "/dashboard/admin/money/refunds?tab=all&status=SUCCEEDED&from=2026-12-09&to=2026-12-09",
    ],
    [
      "0",
      "/dashboard/admin/money/disputes?state=all&from=2026-12-09&to=2026-12-09",
    ],
    [
      "₹0.00 (0)",
      "/dashboard/admin/money/payouts?status=paid&from=2026-12-09&to=2026-12-09",
    ],
  ]);
});

it("leads with a box that opens Find", async () => {
  serve({ counts: {}, queues: {} });
  renderHome();
  fireEvent.click(
    screen.getByRole("button", {
      name: /Find a person, payment, booking or case/,
    }),
  );
  expect(openFind).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(requested()).toHaveLength(2));
});

it("says so when the queues cannot be loaded, and still shows today's money", async () => {
  global.fetch = vi.fn(async (input: RequestInfo | URL) =>
    String(input).startsWith("/api/backoffice/nav-counts")
      ? { ok: false, json: async () => null }
      : { ok: true, json: async () => TODAY },
  ) as unknown as typeof fetch;
  renderHome();
  await screen.findByText("The queues could not be loaded");
  await screen.findByText("Captured");
  expect(screen.queryByText("All caught up")).toBeNull();
});
