/**
 * @vitest-environment jsdom
 */

/**
 * Home: one linked line per queue that holds work, most urgent first (or
 * "Nothing is waiting"), today's money, and the viewer's own cases, limit and
 * site line beside it.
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

import HomePageClient from "@/app/dashboard/(backoffice)/[tree]/home/HomePageClient";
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

const ROOM = {
  room: {
    roomPaise: 2_140_000,
    rollingPaise: 3_000_000,
    perPaymentPaise: 500_000,
  },
};

function answer(url: string, counts: NavCounts): unknown {
  if (url.startsWith("/api/backoffice/nav-counts")) return counts;
  if (url.startsWith("/api/staff/support-inbox")) return { rows: [] };
  if (url.startsWith("/api/backoffice/refund-room")) return ROOM;
  if (url.endsWith("/api/admin/incidents?state=open")) return { total: 0 };
  if (url.startsWith("/api/admin/incidents")) return { incidents: [] };
  return TODAY;
}

function serve(counts: NavCounts) {
  global.fetch = vi.fn(async function (input: RequestInfo | URL) {
    return { ok: true, json: async () => answer(String(input), counts) };
  }) as unknown as typeof fetch;
}

const requested = () =>
  (global.fetch as Mock).mock.calls.map(([url]) => String(url));

function renderHome(
  tree: "admin" | "staff" = "admin",
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const role = tree === "admin" ? "ADMIN" : "STAFF";
  return render(
    <QueryClientProvider client={client}>
      <BackofficeCapabilityProvider
        value={{
          tree,
          basePath: `/dashboard/${tree}`,
          role,
          audience: role,
        }}
        viewerId="op-1"
      >
        <OpenFindProvider value={openFind}>
          <HomePageClient />
        </OpenFindProvider>
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("reads an admin's Home from the queue detail, today's money and their own cases", async () => {
  serve({ counts: {}, queues: {} });
  renderHome();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Home");
  await screen.findByText("Nothing is waiting");
  await screen.findByText("Paid to us");
  await screen.findByText("No case is with you");
  expect(requested().sort()).toEqual([
    "/api/admin/stats",
    "/api/backoffice/nav-counts?tree=admin&detail=1",
    "/api/staff/support-inbox?view=mine&sort=sla",
  ]);
  expect(screen.queryByText("What you can refund today")).toBeNull();
});

it("shows staff what they can still refund today, and whether an outage is open", async () => {
  serve({ counts: {}, queues: {} });
  renderHome("staff");
  await screen.findByText("What you can refund today");
  await screen.findByText("₹21,400.00");
  await screen.findByText("No outage is open");
});

const lineOf = (name: RegExp) => screen.getByRole("link", { name });

it("lists each queue that holds work, deadlines first, then the longest wait", async () => {
  serve({
    counts: {},
    queues: {
      support: { count: 4, oldestAt: "2026-12-03T00:00:00.000Z" },
      supportAtRisk: { count: 1, oldestAt: "2026-12-05T00:00:00.000Z" },
      reports: EMPTY,
      productReports: { count: 2, oldestAt: "2026-12-01T00:00:00.000Z" },
      sessions: { count: 3, oldestAt: "2026-12-02T00:00:00.000Z" },
      heldReferrals: { count: 1, oldestAt: "2026-12-04T00:00:00.000Z" },
    },
  });
  renderHome();
  await screen.findByText("Sessions need a decision");
  const hrefs = [
    /near or past a deadline/,
    /Reported products/,
    /Sessions need a decision/,
    /wait for our reply/,
    /Referral held/,
  ].map((name) => lineOf(name));
  expect(hrefs.map((a) => a.getAttribute("href"))).toEqual([
    "/dashboard/admin/support?view=sla-at-risk",
    "/dashboard/admin/moderation?tab=products",
    "/dashboard/admin/appointments?tab=needs-decision",
    "/dashboard/admin/support",
    "/dashboard/admin/referral-credits?tab=held",
  ]);
  // The page's order is the order of urgency.
  hrefs.slice(1).forEach((line, at) => {
    expect(
      hrefs[at].compareDocumentPosition(line) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  expect(lineOf(/Sessions need/).textContent).toMatch(/3.*has waited/);
  expect(screen.queryByText("Reports to look at")).toBeNull();
  expect(screen.queryByText("Nothing is waiting")).toBeNull();
});

it("shows what is stuck beside the list, opening the Backlog tab", async () => {
  serve({
    counts: {},
    queues: { systemBacklog: { count: 7, oldestAt: null } },
  });
  renderHome();
  const line = await screen.findByRole("link", { name: /7 things are stuck/ });
  expect(line.getAttribute("href")).toBe(
    "/dashboard/admin/system-jobs?tab=backlog",
  );
  // The backlog is not a decision on the list.
  expect(screen.getByText("Nothing is waiting")).toBeInTheDocument();
});

it("says how late a dispute response is, as the Disputes list does, once the date has passed", async () => {
  const now = new Date("2026-12-12T22:00:00.000Z").getTime();
  const respondBy = "2026-12-10T11:36:00.000Z";
  vi.spyOn(Date, "now").mockReturnValue(now);
  serve({
    counts: {},
    queues: {
      disputes: {
        count: 4,
        oldestAt: "2026-10-29T00:00:00.000Z",
        respondBy,
      },
    },
  });
  renderHome();
  const line = await screen.findByRole("link", { name: /Open disputes/ });
  expect(line.getAttribute("href")).toBe("/dashboard/admin/money/disputes");
  // The same words the list's deadline cell shows for this dispute.
  const inList = disputeDeadline(
    { status: "NEEDS_RESPONSE", dueAt: respondBy },
    now,
  )?.text;
  expect(inList).toBe("Overdue by 3 days");
  expect(line.textContent).toContain("Overdue by 3 days");
});

it("puts today's money in one band, each figure a link to its list", async () => {
  serve({ counts: {}, queues: {} });
  renderHome();
  await screen.findByText("Paid to us");
  const links = screen
    .getAllByRole("link")
    .map((a) => a.getAttribute("href"))
    .filter((href) => href?.includes("/money/"));
  // `since` is 00:00 IST on 9 Dec: each link carries that day and the status its figure counts.
  expect(links).toEqual([
    "/dashboard/admin/money/payments?status=SUCCEEDED&from=2026-12-09&to=2026-12-09",
    "/dashboard/admin/money/refunds?tab=all&status=SUCCEEDED&from=2026-12-09&to=2026-12-09",
    "/dashboard/admin/money/payouts?status=paid&from=2026-12-09&to=2026-12-09",
    "/dashboard/admin/money/disputes?state=all&from=2026-12-09&to=2026-12-09",
  ]);
  expect(screen.getByText("₹12,300.00")).toBeInTheDocument();
  expect(screen.getByText("9 payments")).toBeInTheDocument();
});

it("offers Find on a phone", async () => {
  serve({ counts: {}, queues: {} });
  renderHome();
  fireEvent.click(
    screen.getByRole("button", { name: /Find anyone or anything/ }),
  );
  expect(openFind).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(requested()).toHaveLength(3));
});

it("says so when the queues cannot be loaded, and still shows today's money", async () => {
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    return url.startsWith("/api/backoffice/nav-counts")
      ? { ok: false, json: async () => null }
      : { ok: true, json: async () => answer(url, { counts: {} }) };
  }) as unknown as typeof fetch;
  renderHome();
  await screen.findByText("The queues could not be loaded");
  await screen.findByText("Paid to us");
  expect(screen.queryByText("Nothing is waiting")).toBeNull();
});

it("keeps today's money off staff Home, and does not ask for it", async () => {
  serve({ counts: {}, queues: {} });
  renderHome("staff");
  await screen.findByText("No outage is open");
  expect(screen.queryByText("Money today")).toBeNull();
  expect(requested()).not.toContain("/api/admin/stats");
});

it("counts open outages from the server's total, not the first page", async () => {
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    return {
      ok: true,
      json: async () =>
        url.endsWith("?state=open")
          ? { total: 2 }
          : answer(url, { counts: {}, queues: {} }),
    };
  }) as unknown as typeof fetch;
  renderHome("staff");
  await screen.findByText("2 outages are open");
});

it("asks for the refund allowance again each time Home opens", async () => {
  serve({ counts: {}, queues: {} });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnMount: false } },
  });
  client.setQueryData(["backoffice-refund-room"], ROOM);
  renderHome("staff", client);
  await waitFor(() =>
    expect(requested()).toContain("/api/backoffice/refund-room"),
  );
});
