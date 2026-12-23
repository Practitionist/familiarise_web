/**
 * The System health page reads the schedule switch once on the server, with
 * the run figures, so the Problems count on the tab and the table under it
 * agree from the first paint: while scheduled jobs are paused or held an
 * overdue job is not a problem, and only a failing one is. A viewer who may
 * only read incidents is shown that tab alone, and nothing about jobs is read
 * for them.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import * as React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockSearch = vi.hoisted(() => "");
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/dashboard/admin/system-jobs",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
vi.mock("@/lib/navigation/history", () => ({ replaceUrl: vi.fn() }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/lib/auth/reauth-client", () => ({ fetchWithReauth: vi.fn() }));

const mockGuard = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-guard", () => ({
  requireBackofficePage: (...a: unknown[]) => mockGuard(...a),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
const mockReadMetrics = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backoffice/job-run-metrics", async () => ({
  ...(await vi.importActual<typeof import("@/lib/backoffice/job-run-metrics")>(
    "@/lib/backoffice/job-run-metrics",
  )),
  readJobRunMetrics: (...a: unknown[]) => mockReadMetrics(...a),
}));
const mockJobRows = vi.hoisted(() => vi.fn());
vi.mock("@/lib/cron/job-catalog", () => ({
  systemJobRows: () => mockJobRows(),
}));
// The switch is read through the real reader; only Redis is stubbed.
const mockRedisGet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/redis", () => ({
  __esModule: true,
  default: { get: (...a: unknown[]) => mockRedisGet(...a) },
}));

import BackofficeSystemHealthPage from "@/app/dashboard/(backoffice)/[tree]/system-jobs/page";
import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import type { BackofficeCapability } from "@/lib/backoffice/capability";
import type {
  JobRunMetric,
  JobRunMetrics,
} from "@/lib/backoffice/job-run-metrics";
import { opensSystemHealth } from "@/lib/backoffice/system-health-tabs";
import type { SystemJobRow } from "@/lib/cron/job-categories";

const CAP: BackofficeCapability = {
  tree: "admin",
  basePath: "/dashboard/admin",
  role: "ADMIN",
  audience: "ADMIN",
};
const STAFF_CAP: BackofficeCapability = {
  tree: "staff",
  basePath: "/dashboard/staff",
  role: "STAFF",
  audience: "STAFF",
};
/** An admin who opened the staff tree: the audience is staff's. */
const ADMIN_AS_STAFF_CAP: BackofficeCapability = {
  ...STAFF_CAP,
  role: "ADMIN",
};

/** An open incident, with the remedies that gave up as the route sends them to an admin. */
const INCIDENT = {
  id: "inc-1",
  startsAt: "2026-12-01T10:00:00.000Z",
  endsAt: "2026-12-01T11:00:00.000Z",
  reason: "Video provider outage",
  declaredBy: "Asha",
  createdAt: "2026-12-01T12:00:00.000Z",
  enumeratedAt: "2026-12-01T12:05:00.000Z",
  reportedAt: null,
  settledAt: null,
  remedies: { due: 1, done: 4, rebooked: 0, failed: 12 },
  failedRemedies: [
    {
      id: "rem-1",
      kind: "REFUND_NOW",
      paymentId: "pay-1",
      error: "gateway refused the refund",
    },
  ],
};
const INCIDENTS_BODY = {
  incidents: [INCIDENT],
  total: 1,
  page: 1,
  pageSize: 20,
  suggestions: [
    {
      startsAt: "2026-12-02T10:00:00.000Z",
      endsAt: "2026-12-02T11:00:00.000Z",
      signals: 9,
    },
  ],
};

const JOBS: SystemJobRow[] = ["a", "b", "c"].map((id) => ({
  id,
  jobName: id,
  title: `Job ${id.toUpperCase()}`,
  operatorDescription: null,
  schedule: "Every 15 minutes",
  scheduleUtc: "Every 15 minutes",
  confirmPhrase: null,
  runBlocked: null,
}));

const overdue = (
  jobName: string,
  over: Partial<JobRunMetric> = {},
): JobRunMetric => ({
  jobName,
  runs: 0,
  succeeded: 0,
  attention: 0,
  partial: 0,
  failed: 0,
  held: 0,
  skipped: 0,
  idleSkips: 0,
  running: 0,
  p50Ms: null,
  p95Ms: null,
  itemsProcessed: 0,
  lastSuccessAt: "2026-11-01T00:00:00.000Z",
  lastRun: null,
  consecutiveFailures: 0,
  lastError: null,
  missed: { state: "missed", basis: "slo" },
  daily: [],
  ...over,
});

const metricsOf = (jobs: JobRunMetric[]): JobRunMetrics => ({
  days: [],
  environment: "production",
  jobs,
});

const ALL_OVERDUE = metricsOf(JOBS.map((j) => overdue(j.id)));
const ONE_FAILING = metricsOf(
  JOBS.map((j) =>
    overdue(
      j.id,
      j.id === "b" ? { consecutiveFailures: 2, lastError: "Gateway 502" } : {},
    ),
  ),
);

const PAUSED_BANNER =
  "Scheduled jobs are paused before launch. Nothing runs on its own; use Run now.";

async function renderPage(page = loadPage(), cap = CAP) {
  const element = await page;
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider value={cap} viewerId="op-1">
        {element}
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

function loadPage(tree = "admin") {
  return BackofficeSystemHealthPage({
    params: Promise.resolve({ tree }),
    searchParams: Promise.resolve({}),
  });
}

/** The page as the guard admits this viewer, in the staff tree. */
async function renderAs(cap: BackofficeCapability) {
  mockGuard.mockResolvedValue({ cap });
  return renderPage(loadPage(cap.tree), cap);
}

function bodyFor(url: string) {
  if (url === "/api/admin/reconcile") return { ledgerReport: null };
  if (url.startsWith("/api/admin/incidents")) return INCIDENTS_BODY;
  return { requests: [] };
}

const problemRows = () =>
  within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.querySelector("td")?.textContent);

const fetched = () =>
  (global.fetch as Mock).mock.calls.map(([url]) => String(url));

beforeEach(() => {
  vi.clearAllMocks();
  mockSearch = "";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mockGuard.mockResolvedValue({ cap: CAP });
  mockJobRows.mockReturnValue(JOBS);
  mockReadMetrics.mockResolvedValue(ALL_OVERDUE);
  mockRedisGet.mockResolvedValue("paused-prelaunch");
  global.fetch = vi.fn(async function (input: RequestInfo | URL) {
    return {
      ok: true,
      json: async () => bodyFor(String(input)),
    };
  }) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("is admin's page, titled System health, with the four tabs in order", async () => {
  await renderPage();
  expect(mockGuard).toHaveBeenCalledWith(opensSystemHealth, "admin");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "System health",
  );
  expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Problems",
    "Backlog",
    "Incidents",
    "All jobs",
  ]);
});

it("paused with only overdue jobs: says so first, counts no problem and reads All jobs healthy", async () => {
  await renderPage();
  // In the first render, from the server's own read: no client fetch of the switch.
  expect(screen.getByText(PAUSED_BANNER)).toBeTruthy();
  expect(mockRedisGet).toHaveBeenCalledWith("ops:active_cron_platform");
  expect(fetched().some((url) => url.includes("fleet-switch"))).toBe(false);
  expect(screen.getByRole("tab", { name: "Problems" })).toBeTruthy();
  expect(screen.getByText("All jobs healthy")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

it("paused with one failing job: the tab counts one and the table lists that job", async () => {
  mockReadMetrics.mockResolvedValue(ONE_FAILING);
  await renderPage();
  expect(screen.getByText(PAUSED_BANNER)).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Problems (1)" })).toBeTruthy();
  expect(problemRows()).toEqual(["Job B"]);
  expect(screen.queryByText("All jobs healthy")).toBeNull();
});

it.each([
  ["set to run", "netlify"],
  ["absent", null],
])(
  "schedule %s: every overdue job is a problem, counted and listed, with no banner",
  async (_state, value) => {
    mockRedisGet.mockResolvedValue(value);
    await renderPage();
    expect(screen.queryByText(PAUSED_BANNER)).toBeNull();
    expect(screen.getByRole("tab", { name: "Problems (3)" })).toBeTruthy();
    expect(problemRows()).toEqual(["Job A", "Job B", "Job C"]);
  },
);

it("held on another value counts as paused too", async () => {
  mockRedisGet.mockResolvedValue("mumbai");
  await renderPage();
  expect(
    screen.getByText(
      'Scheduled jobs are held: the schedule is switched to "mumbai".',
    ),
  ).toBeTruthy();
  expect(screen.getByText("All jobs healthy")).toBeTruthy();
});

it("claims no pause when the switch cannot be read: overdue jobs stay problems", async () => {
  mockRedisGet.mockRejectedValue(new Error("upstash down"));
  await renderPage();
  expect(screen.queryByText(PAUSED_BANNER)).toBeNull();
  expect(screen.getByRole("tab", { name: "Problems (3)" })).toBeTruthy();
  expect(problemRows()).toHaveLength(3);
});

it("does not wait on a switch that never answers", async () => {
  vi.useFakeTimers();
  try {
    mockRedisGet.mockReturnValue(new Promise(() => {}));
    const page = loadPage();
    await vi.advanceTimersByTimeAsync(1_500);
    vi.useRealTimers();
    await renderPage(page);
  } finally {
    vi.useRealTimers();
  }
  expect(screen.queryByText(PAUSED_BANNER)).toBeNull();
  expect(screen.getByRole("tab", { name: "Problems (3)" })).toBeTruthy();
});

describe.each([
  ["staff", STAFF_CAP],
  ["an admin in the staff tree", ADMIN_AS_STAFF_CAP],
])("for %s, who may read incidents and not manage jobs", (_who, cap) => {
  it("opens on Incidents, the only tab, with the page's own title", async () => {
    await renderAs(cap);
    expect(mockGuard).toHaveBeenCalledWith(opensSystemHealth, "staff");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "System health",
    );
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Incidents",
    ]);
    const table = within(await screen.findByRole("table"));
    expect(table.getByText("Video provider outage")).toBeTruthy();
  });

  it("reads no run figures, no schedule switch and no job list, and says nothing of a pause", async () => {
    // The schedule is paused, which an admin is told first.
    await renderAs(cap);
    await screen.findByRole("table");
    expect(mockReadMetrics).not.toHaveBeenCalled();
    expect(mockRedisGet).not.toHaveBeenCalled();
    expect(mockJobRows).not.toHaveBeenCalled();
    expect(screen.queryByText(PAUSED_BANNER)).toBeNull();
    // The one request is the incidents read; the ledger check and the job routes are not asked.
    expect(fetched()).toEqual(["/api/admin/incidents?page=1"]);
  });

  it("lists each incident with its remedy counts and the hours that look like an outage, and offers no action", async () => {
    await renderAs(cap);
    const table = within(await screen.findByRole("table"));
    expect(table.getByText("Video provider outage")).toBeTruthy();
    expect(
      table.getByText("1 due, 4 done, 0 rebooked free, 12 need a person"),
    ).toBeTruthy();
    expect(table.getByText("Asha")).toBeTruthy();
    expect(screen.getByText(/9 signals/)).toBeTruthy();
    const buttons = screen
      .getAllByRole("button")
      .map((button) => button.textContent ?? "");
    expect(
      buttons.filter((name) => /run|settle|declare|replay|requeue/i.test(name)),
    ).toEqual([]);
    expect(screen.queryByText("Declare an incident")).toBeNull();
    // Which remedy gave up, and why, is for a viewer who may act on it.
    expect(document.body.textContent).not.toContain("Refund failed");
    expect(document.body.textContent).not.toContain("gateway refused");
    expect(screen.queryByRole("link", { name: "Trace" })).toBeNull();
  });
});

it("shows an admin every action on the Incidents tab", async () => {
  mockSearch = "tab=incidents";
  await renderPage();
  const table = within(await screen.findByRole("table"));
  expect(table.getByRole("button", { name: "Settle now" })).toBeTruthy();
  expect(table.getByText("Refund failed")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Declare this window" }),
  ).toBeTruthy();
  expect(screen.getByText("Declare an incident")).toBeTruthy();
});
