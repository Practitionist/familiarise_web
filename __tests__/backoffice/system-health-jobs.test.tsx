/**
 * System health's job tabs and banners: Problems lists the failing and overdue
 * jobs (or says every job is healthy), All jobs lists every job in words with
 * one Run now, a run goes through the audited run route with its reason, and a
 * banner shows only while its fact is true.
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
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listeners = vi.hoisted(() => new Set<() => void>());
const urlStore = vi.hoisted(() => ({
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => window.location.search,
}));
const mockRefresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mockRefresh }),
  usePathname: () => "/dashboard/admin/system-jobs",
  useSearchParams: () => {
    const search = React.useSyncExternalStore(
      urlStore.subscribe,
      urlStore.snapshot,
    );
    return React.useMemo(() => new URLSearchParams(search), [search]);
  },
}));
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    listeners.forEach((listener) => listener());
  },
}));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
const mockFetchWithReauth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/reauth-client", () => ({
  // A run goes on to the served routes; a money check answers what its test sets.
  fetchWithReauth: (url: string, init: RequestInit) =>
    url === "/api/admin/system-jobs/run"
      ? fetch(url, { ...init, cache: "no-store" })
      : mockFetchWithReauth(url, init),
}));

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { SystemHealthBanners } from "@/components/dashboard/backoffice/system-health/SystemHealthBanners";
import { SystemJobsPanel } from "@/components/dashboard/SystemJobsPanel";
import type {
  JobRunMetric,
  JobRunMetrics,
} from "@/lib/backoffice/job-run-metrics";
import type { SystemJobRow } from "@/lib/cron/job-categories";
import { MANUAL_RUN_WORDS } from "@/lib/backoffice/manual-run-words";
import { typedConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import type { ReconcileOverview } from "@/schemas/backoffice/reconciliation";
import { runJobSchema } from "@/schemas/backoffice/system-job-run";

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const metric = (
  over: Partial<JobRunMetric> & { jobName: string },
): JobRunMetric => ({
  runs: 12,
  succeeded: 12,
  attention: 0,
  partial: 0,
  failed: 0,
  held: 0,
  skipped: 0,
  idleSkips: 7,
  running: 0,
  p50Ms: 1_200,
  p95Ms: 4_800,
  itemsProcessed: 3,
  lastSuccessAt: ago(10),
  lastRun: { at: ago(10), status: "COMPLETED", outcome: "COMPLETED" },
  consecutiveFailures: 0,
  lastError: null,
  missed: { state: "ok", basis: "slo" },
  daily: [],
  ...over,
});

const job = (over: Partial<SystemJobRow> & { id: string }): SystemJobRow => ({
  jobName: over.id,
  title: over.id,
  operatorDescription: null,
  schedule: "Every 15 minutes",
  scheduleUtc: "Every 15 minutes",
  confirmPhrase: null,
  runBlocked: null,
  ...over,
});

const JOBS: SystemJobRow[] = [
  job({
    id: "appointment-reminders",
    title: "Appointment reminders",
    operatorDescription:
      "Sends session reminders 24 hours, 1 hour and 15 minutes before a session",
  }),
  job({
    id: "reconcile-refunds",
    jobName: "reconcile-pending-refunds",
    title: "Reconcile pending refunds",
    confirmPhrase: "REFUND",
  }),
  job({
    id: "reconcile-ledgers",
    title: "Reconcile ledgers",
    schedule: "Hourly, 01:30 IST to 04:30 IST, daily",
    scheduleUtc: "Hourly, 20:00 UTC to 23:00 UTC, daily",
  }),
  job({ id: "ops-digest", title: "Daily ops digest" }),
];

const METRICS: JobRunMetrics = {
  days: [],
  environment: "production",
  jobs: [
    metric({ jobName: "appointment-reminders" }),
    metric({
      jobName: "reconcile-pending-refunds",
      consecutiveFailures: 3,
      lastSuccessAt: ago(300),
      lastRun: { at: ago(5), status: "FAILED", outcome: "FAILED" },
      lastError: "Razorpay answered 502 for the refund list",
    }),
    metric({ jobName: "reconcile-ledgers" }),
    metric({
      jobName: "ops-digest",
      lastSuccessAt: ago(4_000),
      missed: { state: "missed", basis: "slo" },
    }),
  ],
};

const HEALTHY: JobRunMetrics = {
  ...METRICS,
  jobs: JOBS.map((j) => metric({ jobName: j.jobName })),
};

let overview: ReconcileOverview = { ledgerReport: null };
const RUNNING_SCHEDULE = { value: "netlify", netlifyTickerRuns: true };
const PAUSED_SCHEDULE = { value: "paused-prelaunch", netlifyTickerRuns: false };
let runAnswer: { status: number; outcome: string | null; body: unknown } = {
  status: 200,
  outcome: "COMPLETED",
  body: { processed: 4 },
};

function serve() {
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/admin/reconcile")
      return { ok: true, json: async () => overview };
    if (url.startsWith("/api/staff/system-jobs/requests"))
      return { ok: true, json: async () => ({ requests: [] }) };
    if (url.startsWith("/api/staff/system-jobs/executions")) {
      return {
        ok: true,
        json: async () => ({
          executions: [
            {
              id: "run-1",
              status: "FAILED",
              startedAt: ago(5),
              durationMs: 2_300,
              outcome: "FAILED",
              result: {},
              errorLog: "Razorpay answered 502 for the refund list",
            },
            {
              id: "run-2",
              status: "COMPLETED",
              startedAt: ago(300),
              durationMs: 900,
              outcome: "COMPLETED",
              result: { summary: { processed: 4 } },
              errorLog: null,
            },
          ],
        }),
      };
    }
    if (url === "/api/admin/system-jobs/run") {
      return {
        ok: runAnswer.status < 400,
        status: runAnswer.status,
        headers: new Headers(
          runAnswer.outcome ? { "x-run-outcome": runAnswer.outcome } : {},
        ),
        json: async () => runAnswer.body,
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

const calls = (prefix: string) =>
  (global.fetch as Mock).mock.calls.filter(([url]) =>
    String(url).startsWith(prefix),
  );

function wrap(ui: React.ReactElement) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider
        value={{
          tree: "admin",
          basePath: "/dashboard/admin",
          role: "ADMIN",
          audience: "ADMIN",
        }}
        viewerId="admin-1"
      >
        {ui}
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

const renderPanel = (
  view: "problems" | "all",
  metrics: JobRunMetrics | null = METRICS,
  schedulePaused = false,
  jobs: SystemJobRow[] = JOBS,
) =>
  wrap(
    <SystemJobsPanel
      view={view}
      jobs={jobs}
      metrics={metrics}
      environment="production"
      schedulePaused={schedulePaused}
    />,
  );

/** The desktop table; the phone cards repeat every row. */
const table = () => within(screen.getByRole("table"));
const rowOf = (name: string) => {
  const row = table().getByText(name).closest("tr");
  if (!row) throw new Error(`no row for ${name}`);
  return within(row);
};

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/dashboard/admin/system-jobs");
  overview = { ledgerReport: null };
  runAnswer = { status: 200, outcome: "COMPLETED", body: { processed: 4 } };
  serve();
});
afterEach(cleanup);

describe("Problems", () => {
  it("lists the failing job first, then the overdue one, and no healthy job", () => {
    renderPanel("problems");
    const names = table()
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.querySelector("td")?.textContent);
    expect(names).toEqual(["Reconcile pending refunds", "Daily ops digest"]);
    expect(
      table()
        .getAllByRole("columnheader")
        .map((th) => th.textContent)
        .filter(Boolean),
    ).toEqual(["Job", "Last success", "Failures in a row", "Last error"]);
  });

  it("shows a failing job's streak and its last error, in full on hover", () => {
    renderPanel("problems");
    const row = rowOf("Reconcile pending refunds");
    expect(row.getByText("3")).toBeTruthy();
    const error = row.getByText("Razorpay answered 502 for the refund list");
    expect(error.getAttribute("title")).toBe(
      "Razorpay answered 502 for the refund list",
    );
    expect(row.getByText(/\(.* ago\)/)).toBeTruthy();
    expect(row.getByRole("button", { name: "Run now" })).toBeTruthy();
    expect(row.getByRole("button", { name: "View runs" })).toBeTruthy();
    // An overdue job has no error to show.
    expect(
      rowOf("Daily ops digest").getByText("Has not finished on schedule"),
    ).toBeTruthy();
  });

  it("says every job is healthy when none is failing or overdue", () => {
    renderPanel("problems", HEALTHY);
    expect(screen.getByText("All jobs healthy")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  describe("while scheduled jobs are paused or held", () => {
    const OVERDUE_ONLY: JobRunMetrics = {
      ...METRICS,
      jobs: JOBS.map((j) =>
        metric({
          jobName: j.jobName,
          lastSuccessAt: ago(4_000),
          missed: { state: "missed", basis: "slo" },
        }),
      ),
    };

    it("does not call an overdue job a problem: with nothing failing, every job is healthy", () => {
      renderPanel("problems", OVERDUE_ONLY, true);
      expect(screen.getByText("All jobs healthy")).toBeTruthy();
      expect(screen.queryByRole("table")).toBeNull();
    });

    it("lists the one failing job and none of the overdue ones", () => {
      const oneFailing: JobRunMetrics = {
        ...OVERDUE_ONLY,
        jobs: OVERDUE_ONLY.jobs.map((m) =>
          m.jobName === "reconcile-pending-refunds"
            ? { ...m, consecutiveFailures: 2, lastError: "Gateway timeout" }
            : m,
        ),
      };
      renderPanel("problems", oneFailing, true);
      const names = table()
        .getAllByRole("row")
        .slice(1)
        .map((row) => row.querySelector("td")?.textContent);
      expect(names).toEqual(["Reconcile pending refunds"]);
      expect(screen.queryByText("All jobs healthy")).toBeNull();
    });

    it("lists the same overdue jobs as problems once the schedule runs again", () => {
      renderPanel("problems", OVERDUE_ONLY, false);
      expect(table().getAllByRole("row")).toHaveLength(JOBS.length + 1);
      expect(screen.queryByText("All jobs healthy")).toBeNull();
    });

    it("shows an overdue job as Paused on All jobs, and a failing one still as Failing", () => {
      renderPanel("all", METRICS, true);
      expect(rowOf("Daily ops digest").getByText("Paused")).toBeTruthy();
      expect(rowOf("Daily ops digest").queryByText("Overdue")).toBeNull();
      expect(
        rowOf("Reconcile pending refunds").getByText("Failing"),
      ).toBeTruthy();
      // A job inside its budget is not relabelled.
      expect(rowOf("Appointment reminders").getByText("Healthy")).toBeTruthy();
    });
  });

  it("says the run history could not be read instead of calling the jobs healthy", () => {
    renderPanel("problems", null);
    expect(
      screen.getByText("Run history could not be read. Run now still works."),
    ).toBeTruthy();
    expect(screen.queryByText("All jobs healthy")).toBeNull();
  });
});

describe("All jobs", () => {
  it("lists every job once, by its name, with what it does, its schedule and its state", () => {
    const { container } = renderPanel("all");
    expect(
      table()
        .getAllByRole("columnheader")
        .map((th) => th.textContent)
        .filter(Boolean),
    ).toEqual(["Job", "Schedule", "Last run", "Status"]);
    expect(table().getAllByRole("row")).toHaveLength(JOBS.length + 1);
    const reminders = rowOf("Appointment reminders");
    expect(
      reminders.getByText(
        "Sends session reminders 24 hours, 1 hour and 15 minutes before a session",
      ),
    ).toBeTruthy();
    expect(reminders.getByText("Every 15 minutes")).toBeTruthy();
    expect(reminders.getByText("Healthy")).toBeTruthy();
    expect(
      rowOf("Reconcile pending refunds").getByText("Failing"),
    ).toBeTruthy();
    expect(rowOf("Daily ops digest").getByText("Overdue")).toBeTruthy();
    // A job with no operator sentence shows its name alone, never the slug or engineer prose.
    expect(rowOf("Daily ops digest").queryByText("ops-digest")).toBeNull();
    // The schedule's UTC reading is one hover away.
    expect(
      rowOf("Reconcile ledgers")
        .getByText("Hourly, 01:30 IST to 04:30 IST, daily")
        .getAttribute("title"),
    ).toBe("Hourly, 20:00 UTC to 23:00 UTC, daily");
    // No per-job cards and no category headings.
    expect(container.querySelectorAll("h2, h3")).toHaveLength(0);
  });

  it("filters by a search kept in the URL", async () => {
    window.history.replaceState(
      null,
      "",
      "/dashboard/admin/system-jobs?tab=jobs&q=ledger",
    );
    renderPanel("all");
    expect(table().getAllByRole("row")).toHaveLength(2);
    expect(rowOf("Reconcile ledgers")).toBeTruthy();
  });

  it("opens a job's last runs and its seven-day figures from its row", async () => {
    renderPanel("all");
    fireEvent.click(table().getByText("Reconcile pending refunds"));
    const drawer = within(await screen.findByRole("dialog"));
    expect(
      await drawer.findByText("Razorpay answered 502 for the refund list"),
    ).toBeTruthy();
    // Each run's result, beside the figure of the same name.
    expect(drawer.getAllByText("Failed").length).toBeGreaterThan(1);
    expect(drawer.getByText("Completed")).toBeTruthy();
    expect(drawer.getByText("2.3 s")).toBeTruthy();
    // The runs are read by the name the job's run rows carry, for this environment.
    expect(calls("/api/staff/system-jobs/executions")[0][0]).toBe(
      "/api/staff/system-jobs/executions?jobId=reconcile-pending-refunds&limit=20&environment=production",
    );
    expect(drawer.getByText("Run figures, last 7 days")).toBeTruthy();
    expect(drawer.getByText("Skipped with no work")).toBeTruthy();
    expect(drawer.getByText("Slow run time (95th percentile)")).toBeTruthy();
  });
});

describe("Run now", () => {
  const typeReason = (text: string) =>
    fireEvent.change(screen.getByLabelText("Why run it by hand?"), {
      target: { value: text },
    });
  const confirm = () =>
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Run now",
    });

  it("posts the job, the reason and one idempotency key to the audited run route, then re-reads the page", async () => {
    renderPanel("all");
    fireEvent.click(
      rowOf("Appointment reminders").getByRole("button", { name: "Run now" }),
    );
    expect(
      screen.getByText(
        "Sends session reminders 24 hours, 1 hour and 15 minutes before a session. Schedule: Every 15 minutes.",
      ),
    ).toBeTruthy();
    // No reason, no run.
    expect((confirm() as HTMLButtonElement).disabled).toBe(true);
    typeReason("checking after the reminder fix");
    fireEvent.click(confirm());

    await waitFor(() =>
      expect(calls("/api/admin/system-jobs/run")).toHaveLength(1),
    );
    const [, init] = calls("/api/admin/system-jobs/run")[0];
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      jobId: "appointment-reminders",
      reason: "checking after the reminder fix",
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Appointment reminders completed" }),
    );
    // Every run starts from the one route.
    expect(
      (global.fetch as Mock).mock.calls.filter(([, i]) => i?.method === "POST"),
    ).toHaveLength(1);
  });

  it("asks a money job for its typed phrase as well as the reason", () => {
    renderPanel("all");
    fireEvent.click(
      rowOf("Reconcile pending refunds").getByRole("button", {
        name: "Run now",
      }),
    );
    typeReason("gateway was down earlier");
    expect((confirm() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/to confirm/), {
      target: { value: "REFUND" },
    });
    expect((confirm() as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["process-payouts", "PAY", /send payouts to more than one person/],
    ["settle-platform-incidents", "REFUND", /refund more than one person/],
    [
      "maintenance-booking-remediation",
      "CANCEL",
      /cancel bookings for more than one person/,
    ],
  ])(
    "warns before %s and sends the typed %s in a body the route's schema takes",
    async (id, word, warning) => {
      renderPanel("all", METRICS, false, [
        job({
          id,
          title: "Money run",
          confirmPhrase: MANUAL_RUN_WORDS[id] ?? null,
        }),
      ]);
      fireEvent.click(
        rowOf("Money run").getByRole("button", { name: "Run now" }),
      );
      expect(screen.getByText(warning)).toBeTruthy();
      typeReason("the run was missed overnight");
      expect((confirm() as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(screen.getByLabelText(/to confirm/), {
        target: { value: word },
      });
      fireEvent.click(confirm());

      await waitFor(() =>
        expect(calls("/api/admin/system-jobs/run")).toHaveLength(1),
      );
      const [, init] = calls("/api/admin/system-jobs/run")[0];
      // Sent through the helper that opens the sign-in dialog on REAUTH_REQUIRED.
      expect(init.cache).toBe("no-store");
      expect(runJobSchema.parse(JSON.parse(init.body))).toMatchObject({
        jobId: id,
        confirm: word,
      });
    },
  );

  it("keeps the dialog open with the route's refusal when the job lock is held", async () => {
    runAnswer = {
      status: 409,
      outcome: null,
      body: { error: "Another run of this job holds the lock." },
    };
    renderPanel("all");
    fireEvent.click(
      rowOf("Appointment reminders").getByRole("button", { name: "Run now" }),
    );
    typeReason("second try");
    fireEvent.click(confirm());
    expect(
      await screen.findByText("Another run of this job holds the lock."),
    ).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("reports a stand-down as a plain notice, not a failure", async () => {
    runAnswer = {
      status: 409,
      outcome: "HELD",
      body: { error: "The job is already running." },
    };
    renderPanel("all");
    fireEvent.click(
      rowOf("Appointment reminders").getByRole("button", { name: "Run now" }),
    );
    typeReason("second try");
    fireEvent.click(confirm());
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: "Appointment reminders held",
        description: "The job is already running.",
      }),
    );
  });

  it("says in a plain sentence when earnings were already paid out, with no alarm word", async () => {
    runAnswer = {
      status: 200,
      outcome: "COMPLETED",
      body: { alreadyPaidCount: 2 },
    };
    renderPanel("all");
    fireEvent.click(
      rowOf("Appointment reminders").getByRole("button", { name: "Run now" }),
    );
    typeReason("after the dispute webhook");
    fireEvent.click(confirm());
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "2 earnings were already paid out when their dispute was lost",
          description: "Recover each one by hand.",
        }),
      ),
    );
    for (const [toast] of mockToast.mock.calls) {
      expect(JSON.stringify(toast)).not.toMatch(/CRITICAL|Manual Recovery/);
    }
  });

  it("offers no run for a job whose first window has not come round", () => {
    const blocked = [
      job({
        id: "tds-return-draft",
        title: "TDS return draft",
        runBlocked: "This job has not had a scheduled window yet.",
      }),
    ];
    wrap(
      <SystemJobsPanel
        view="all"
        jobs={blocked}
        metrics={null}
        environment="production"
        schedulePaused={false}
      />,
    );
    const button = rowOf("TDS return draft").getByRole("button", {
      name: "Run now",
    });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("money checks", () => {
  const ledgerReport = (
    status: "RUNNING" | "FAILED" | "COMPLETED" | "UNKNOWN",
    ok = false,
  ) => ({
    id: "report-1",
    runAt: "2026-10-23T00:00:00.000Z",
    isBalanced: ok,
    scope: "full",
    status,
  });

  it("runs one batch of a check through its own audited route, with the reason and its job's word, from the job's row", async () => {
    mockFetchWithReauth.mockResolvedValue({
      ok: true,
      json: async () => ({
        job: "refunds",
        batch: { processed: 25, limit: 25, full: true },
      }),
    });
    renderPanel("all");
    // Only the four checked jobs carry the action.
    expect(
      table().getAllByRole("button", { name: "Run check now" }),
    ).toHaveLength(2);
    fireEvent.click(
      rowOf("Reconcile pending refunds").getByRole("button", {
        name: "Run check now",
      }),
    );
    fireEvent.change(
      screen.getByLabelText("Reason (kept in the activity log)"),
      {
        target: { value: "refunds look stuck" },
      },
    );
    expect(screen.getByText(/refund more than one person/)).toBeTruthy();
    const run = within(screen.getByRole("dialog")).getByRole("button", {
      name: "Run",
    });
    expect((run as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/to confirm/), {
      target: { value: "REFUND" },
    });
    fireEvent.click(run);
    await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
    const [url, init] = mockFetchWithReauth.mock.calls[0];
    expect(url).toBe("/api/admin/reconcile/refunds");
    const body = JSON.parse(init.body);
    expect(body).toEqual({ reason: "refunds look stuck", confirm: "REFUND" });
    expect(typedConfirmShape.confirm.parse(body.confirm)).toBe("REFUND");
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: "Checked a full batch of 25; more may remain, so run it again",
      }),
    );
  });

  it("offers to continue an unfinished ledger check without calling it a mismatch", async () => {
    overview = { ledgerReport: ledgerReport("RUNNING") };
    wrap(
      <>
        <SystemHealthBanners fleet={RUNNING_SCHEDULE} />
        <SystemJobsPanel
          view="all"
          jobs={JOBS}
          metrics={METRICS}
          environment="production"
          schedulePaused={false}
        />
      </>,
    );
    expect(
      await rowOf("Reconcile ledgers").findByRole("button", {
        name: "Continue check",
      }),
    ).toBeTruthy();
    expect(screen.queryByText(/found mismatches/)).toBeNull();
    expect(screen.queryByText(/did not finish/)).toBeNull();
  });

  it("tells a check that did not finish from one that found mismatches", async () => {
    overview = { ledgerReport: ledgerReport("FAILED") };
    wrap(
      <>
        <SystemHealthBanners fleet={RUNNING_SCHEDULE} />
        <SystemJobsPanel
          view="all"
          jobs={JOBS}
          metrics={METRICS}
          environment="production"
          schedulePaused={false}
        />
      </>,
    );
    expect(await screen.findByText(/did not finish/)).toBeTruthy();
    expect(
      rowOf("Reconcile ledgers").getByRole("button", { name: "Restart check" }),
    ).toBeTruthy();
    expect(screen.queryByText(/found mismatches/)).toBeNull();
  });

  it("does not invent a verdict for a check with no recorded completion", async () => {
    overview = { ledgerReport: ledgerReport("UNKNOWN") };
    wrap(<SystemHealthBanners fleet={RUNNING_SCHEDULE} />);
    await waitFor(() => expect(calls("/api/admin/reconcile")).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("banners", () => {
  it("shows nothing while the scheduler runs and the ledger is clean", async () => {
    overview = {
      ledgerReport: {
        id: "r",
        runAt: "2026-10-23T00:00:00.000Z",
        isBalanced: true,
        scope: "full",
        status: "COMPLETED",
      },
    };
    const { container } = wrap(
      <SystemHealthBanners fleet={RUNNING_SCHEDULE} />,
    );
    await waitFor(() => expect(calls("/api/admin/reconcile")).toHaveLength(1));
    await waitFor(() => expect(container.textContent).toBe(""));
  });

  it("says at once, from the server's read, that scheduled jobs are paused before launch", () => {
    wrap(<SystemHealthBanners fleet={PAUSED_SCHEDULE} />);
    // No wait: the fact arrives with the page, not from a client fetch.
    expect(
      screen.getByText(
        "Scheduled jobs are paused before launch. Nothing runs on its own; use Run now.",
      ),
    ).toBeTruthy();
    expect(calls("/api/admin/system-jobs/fleet-switch")).toHaveLength(0);
  });

  it("names the value when the schedule is switched elsewhere", () => {
    wrap(
      <SystemHealthBanners
        fleet={{ value: "mumbai", netlifyTickerRuns: false }}
      />,
    );
    expect(
      screen.getByText(
        'Scheduled jobs are held: the schedule is switched to "mumbai".',
      ),
    ).toBeTruthy();
  });

  it("says once that email sending is stopped, until when and why, with the mail waiting behind it", () => {
    wrap(
      <SystemHealthBanners
        fleet={RUNNING_SCHEDULE}
        emailStop={{
          stop: {
            reason: "DAILY_QUOTA",
            until: "2026-10-24T00:00:00.000Z",
            fromLimit: false,
          },
          usage: [],
          heldTiers: [],
          waiting: 12,
          limits: [],
          limitsFrom: "admin",
          usageReadAt: null,
          planSetBy: null,
          reserveOff: false,
        }}
      />,
    );
    const banner = screen.getByText(/^Email sending stopped until/);
    expect(banner.textContent).toMatch(
      /^Email sending stopped until .+ \(daily sending quota reached; Resend refused a send\), 12 emails waiting\.$/,
    );
  });

  it("says which mail the quota reserve holds, with the quota used, while sending runs", () => {
    wrap(
      <SystemHealthBanners
        fleet={RUNNING_SCHEDULE}
        emailStop={{
          stop: null,
          usage: [
            { window: "daily", used: 80, limit: 100 },
            { window: "monthly", used: 1_200, limit: 3_000 },
          ],
          heldTiers: ["OPTIONAL", "CAMPAIGN"],
          waiting: 3,
          limits: [],
          limitsFrom: "admin",
          usageReadAt: null,
          planSetBy: null,
          reserveOff: false,
        }}
      />,
    );
    expect(screen.getByText(/^Email quota:/).textContent).toBe(
      "Email quota: daily 80 of 100 used, monthly 1200 of 3000 used; optional and campaign mail held until the quota resets or allows more, 3 emails waiting.",
    );
    expect(screen.queryByText(/^Email sending stopped/)).toBeNull();
  });

  it("says a stop the plan limit wrote is lifted by a higher limit", () => {
    wrap(
      <SystemHealthBanners
        fleet={RUNNING_SCHEDULE}
        emailStop={{
          stop: {
            reason: "DAILY_QUOTA",
            until: "2026-10-24T00:00:00.000Z",
            fromLimit: true,
          },
          usage: [],
          heldTiers: [],
          waiting: 2,
          limits: [],
          limitsFrom: "admin",
          usageReadAt: null,
          planSetBy: null,
          reserveOff: false,
        }}
      />,
    );
    expect(
      screen.getByText(/^Email sending stopped until/).textContent,
    ).toContain(
      "daily sending quota reached; the plan limit in force was reached, and a higher limit lifts it",
    );
  });

  it("warns that the email reserve is off while no monthly limit is known", () => {
    wrap(
      <SystemHealthBanners
        fleet={RUNNING_SCHEDULE}
        emailStop={{
          stop: null,
          usage: [],
          heldTiers: [],
          waiting: 0,
          limits: [],
          limitsFrom: "admin",
          usageReadAt: null,
          planSetBy: null,
          reserveOff: true,
        }}
      />,
    );
    expect(
      screen.getByText(
        /^Email reserve is off: no plan limit is known for the month/,
      ),
    ).toBeTruthy();
  });

  it("claims nothing when the switch could not be read", async () => {
    const { container } = wrap(<SystemHealthBanners fleet={null} />);
    await waitFor(() => expect(calls("/api/admin/reconcile")).toHaveLength(1));
    await waitFor(() => expect(container.textContent).toBe(""));
  });

  it("says the last ledger check found mismatches, with a link to the check", async () => {
    overview = {
      ledgerReport: {
        id: "r",
        runAt: "2026-10-23T00:00:00.000Z",
        isBalanced: false,
        scope: "full",
        status: "COMPLETED",
      },
    };
    wrap(<SystemHealthBanners fleet={RUNNING_SCHEDULE} />);
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toMatch(
      /The last ledger check .* found mismatches\./,
    );
    expect(within(banner).getByRole("link").getAttribute("href")).toBe(
      "/dashboard/admin/system-jobs?tab=jobs&q=ledger",
    );
  });
});
