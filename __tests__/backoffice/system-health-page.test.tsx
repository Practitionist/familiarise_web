/**
 * The System health page reads the schedule switch once on the server, with
 * the run figures, so the Problems count on the tab and the table under it
 * agree from the first paint: while scheduled jobs are paused or held an
 * overdue job is not a problem, and only a failing one is.
 */
import * as React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  usePathname: () => "/dashboard/admin/system-jobs",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/navigation/history", () => ({ replaceUrl: jest.fn() }));
jest.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/auth/reauth-client", () => ({ fetchWithReauth: jest.fn() }));

const mockGuard = jest.fn();
jest.mock("@/lib/auth-guard", () => ({
  requireBackofficePage: (...a: unknown[]) => mockGuard(...a),
}));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
const mockReadMetrics = jest.fn();
jest.mock("@/lib/backoffice/job-run-metrics", () => ({
  ...jest.requireActual("@/lib/backoffice/job-run-metrics"),
  readJobRunMetrics: (...a: unknown[]) => mockReadMetrics(...a),
}));
const mockJobRows = jest.fn();
jest.mock("@/lib/cron/job-catalog", () => ({
  systemJobRows: () => mockJobRows(),
}));
// The switch is read through the real reader; only Redis is stubbed.
const mockRedisGet = jest.fn();
jest.mock("@/lib/redis", () => ({
  __esModule: true,
  default: { get: (...a: unknown[]) => mockRedisGet(...a) },
}));

import BackofficeSystemHealthPage from "@/app/dashboard/(backoffice)/[tree]/system-jobs/page";
import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import type {
  JobRunMetric,
  JobRunMetrics,
} from "@/lib/backoffice/job-run-metrics";
import type { SystemJobRow } from "@/lib/cron/job-categories";

const CAP = {
  tree: "admin",
  basePath: "/dashboard/admin",
  role: "ADMIN",
  audience: "ADMIN",
} as const;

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

async function renderPage(page = loadPage()) {
  const element = await page;
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider value={CAP} viewerId="admin-1">
        {element}
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

function loadPage() {
  return BackofficeSystemHealthPage({
    params: Promise.resolve({ tree: "admin" }),
    searchParams: Promise.resolve({}),
  });
}

const problemRows = () =>
  within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.querySelector("td")?.textContent);

const fetched = () =>
  (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  mockGuard.mockResolvedValue({ cap: CAP });
  mockJobRows.mockReturnValue(JOBS);
  mockReadMetrics.mockResolvedValue(ALL_OVERDUE);
  mockRedisGet.mockResolvedValue("paused-prelaunch");
  global.fetch = jest.fn(async (input: RequestInfo | URL) => ({
    ok: true,
    json: async () =>
      String(input) === "/api/admin/reconcile"
        ? { ledgerReport: null }
        : { requests: [] },
  })) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

it("is admin's page, titled System health, with the four tabs in order", async () => {
  await renderPage();
  expect(mockGuard).toHaveBeenCalledWith("systemJobs.manage", "admin");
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
  jest.useFakeTimers();
  try {
    mockRedisGet.mockReturnValue(new Promise(() => {}));
    const page = loadPage();
    await jest.advanceTimersByTimeAsync(1_500);
    jest.useRealTimers();
    await renderPage(page);
  } finally {
    jest.useRealTimers();
  }
  expect(screen.queryByText(PAUSED_BANNER)).toBeNull();
  expect(screen.getByRole("tab", { name: "Problems (3)" })).toBeTruthy();
});
