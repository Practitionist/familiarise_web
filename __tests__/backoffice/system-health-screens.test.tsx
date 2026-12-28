/**
 * System health's screens: which jobs are a problem, running one by hand, the
 * money check, what got stuck, and saying our side broke. Each action is
 * checked for its warning, what it sends (parsed by its route) and a refusal.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { z } from "zod";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  reads,
  refresh,
  refusal,
  renderConsole,
  reply,
  row,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import { EmailPanel } from "@/components/dashboard/backoffice/system-health/EmailPanel";
import { IncidentsTab } from "@/components/dashboard/backoffice/system-health/IncidentsTab";
import { SystemBacklog } from "@/components/dashboard/backoffice/system-health/SystemBacklog";
import { SystemHealthBanners } from "@/components/dashboard/backoffice/system-health/SystemHealthBanners";
import { SystemJobsPanel } from "@/components/dashboard/SystemJobsPanel";
import { POST as declare } from "@/app/api/admin/incidents/route";
import { POST as settle } from "@/app/api/admin/incidents/[incidentId]/settle/route";
import { POST as planLimit } from "@/app/api/admin/system-jobs/email-plan-limit/route";
import type { JobRunMetric } from "@/lib/backoffice/job-run-metrics";
import { MANUAL_RUN_WORDS } from "@/lib/backoffice/manual-run-words";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { typedConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import type { SystemJobRow } from "@/lib/cron/job-categories";
import type { SendingStopView } from "@/lib/email/sending-stop-copy";
import { parkedCaptureRefundBody } from "@/lib/payments/operations/parked-capture-refund";
import { runJobSchema } from "@/schemas/backoffice/system-job-run";

const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

const metric = (
  jobName: string,
  over: Partial<JobRunMetric> = {},
): JobRunMetric => ({
  jobName,
  runs: 12,
  succeeded: 12,
  attention: 0,
  partial: 0,
  failed: 0,
  held: 0,
  skipped: 0,
  idleSkips: 0,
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
const job = (id: string, over: Partial<SystemJobRow> = {}): SystemJobRow => ({
  id,
  jobName: id,
  category: "Payments",
  title: id,
  operatorDescription: null,
  schedule: "Every 15 minutes",
  scheduleUtc: "Every 15 minutes",
  confirmPhrase: null,
  runBlocked: null,
  ...over,
});
const JOBS = [
  job("appointment-reminders", {
    title: "Appointment reminders",
    operatorDescription: "Reminds people before a session",
  }),
  job("reconcile-refunds", { title: "Check refunds", confirmPhrase: "REFUND" }),
  job("reconcile-ledgers", { title: "Check the books" }),
  job("ops-digest", { title: "Daily summary" }),
];
const failing = metric("reconcile-refunds", {
  consecutiveFailures: 3,
  lastSuccessAt: ago(300),
  lastError: "Razorpay answered 502",
});
const late = metric("ops-digest", {
  lastSuccessAt: ago(4_000),
  missed: { state: "missed", basis: "slo" },
});
const METRICS = [
  metric("appointment-reminders"),
  failing,
  metric("reconcile-ledgers"),
  late,
];

const RUN = "/api/admin/system-jobs/run";
const BOOKS = "/api/admin/reconcile";
const FAILED_RUN = {
  id: "run-1",
  status: "FAILED",
  startedAt: ago(5),
  durationMs: 2_300,
  outcome: "FAILED",
  result: {},
  errorLog: "Razorpay answered 502",
};
const idle = {
  [BOOKS]: { ledgerReport: null },
  "/api/staff/system-jobs/requests": { requests: [] },
  "/api/staff/system-jobs/executions": {
    executions: [FAILED_RUN],
  },
};
const openJobs = (
  view: "problems" | "all",
  {
    jobs = JOBS,
    metrics = METRICS as JobRunMetric[] | null,
    schedulePaused = false,
    path = "",
  } = {},
  routes: object = {},
) => {
  serve({ ...idle, ...routes });
  renderConsole(
    <SystemJobsPanel
      view={view}
      jobs={jobs}
      metrics={
        metrics && { days: [], environment: "production", jobs: metrics }
      }
      environment="production"
      schedulePaused={schedulePaused}
    />,
    { path },
  );
};

describe("the jobs that are not working", () => {
  it("lists the failing one and the late one, with why, and no healthy one", async () => {
    openJobs("problems");
    const bad = await row("Check refunds");
    expect(
      bad.getByText(/Failed 3 times in a row · last worked 5 hours ago/),
    ).toBeInTheDocument();
    expect(bad.getByText("“Razorpay answered 502”")).toBeInTheDocument();
    const behind = await row("Daily summary");
    expect(
      behind.getByText(/it should run every 15 minutes/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Appointment reminders")).toBeNull();
  });

  it("does not call a late job a problem while jobs are paused", async () => {
    openJobs("problems", { schedulePaused: true, metrics: [late] });
    expect(
      await screen.findByText("Everything is running"),
    ).toBeInTheDocument();
  });

  it("says when the runs could not be read, never that all is well", async () => {
    openJobs("problems", { metrics: null });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "We couldn’t read which jobs ran.",
    );
    expect(screen.queryByText("Everything is running")).toBeNull();
  });
});

describe("every job", () => {
  it("is found by what it does, kept in the address", async () => {
    openJobs("all", { path: "?q=remind" });
    expect(
      await screen.findByText("Reminds people before a session"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Daily summary")).toBeNull();
  });

  it("opens its last runs and its week in figures", async () => {
    openJobs("all");
    press("Check refunds");
    const drawer = await dialog();
    expect(await drawer.findByText("Took 2.3 seconds")).toBeInTheDocument();
    expect(drawer.getByText("3 times in a row")).toBeInTheDocument();
    expect(drawer.getByText("12 runs")).toBeInTheDocument();
  });

  it("shows a failed run's whole error", async () => {
    const errorLog = Array.from({ length: 12 }, (_, i) => `line ${i}`).join(
      "\n",
    );
    openJobs("all", undefined, {
      "/api/staff/system-jobs/executions": {
        executions: [{ ...FAILED_RUN, errorLog }],
      },
    });
    press("Check refunds");
    const shown = await (await dialog()).findByText(/line 11/);
    expect(shown.className).not.toMatch(/line-clamp|truncate/);
  });

  it("says a run started by hand partly failed when part of it did", async () => {
    const run = {
      job: "refund-check",
      status: "DONE",
      attempts: 1,
      createdAt: ago(5),
    };
    openJobs("all", undefined, {
      "/api/staff/system-jobs/requests": {
        requests: [
          { ...run, id: "r-1", lastError: "2 of 9 were refused" },
          { ...run, id: "r-2", lastError: null, job: "other-job" },
        ],
      },
    });
    const part = await row(/2 of 9 were refused/);
    expect(part.getByText("Partly failed")).toBeInTheDocument();
    expect(part.queryByText("Worked")).toBeNull();
    expect((await row("other-job")).getByText("Worked")).toBeInTheDocument();
  });

  it("offers no run for a job that can't be run yet", async () => {
    openJobs("all", {
      jobs: [job("new-job", { runBlocked: "Its first run is on 1 January." })],
      metrics: [],
    });
    press("new-job");
    const drawer = await dialog();
    expect(drawer.getByText("Its first run is on 1 January.")).toBeVisible();
    expect(drawer.getByRole("button", { name: "Run it now" })).toBeDisabled();
  });
});

describe("running a job by hand", () => {
  async function ask(id: string, answer: unknown) {
    openJobs(
      "all",
      {
        jobs: [
          job(id, {
            title: "The job",
            confirmPhrase: MANUAL_RUN_WORDS[id] ?? null,
          }),
        ],
        metrics: [],
      },
      { [`POST ${RUN}`]: answer },
    );
    press("The job");
    press("Run it now", await dialog());
    type("Reason", "missed overnight");
  }

  it.each([
    ["process-payouts", "PAY", /send payouts to more than one person/],
    ["settle-platform-incidents", "REFUND", /refund more than one person/],
    [
      "maintenance-booking-remediation",
      "CANCEL",
      /cancel bookings for more than one person/,
    ],
  ])("warns before %s and needs %s typed", async (id, word, warning) => {
    await ask(
      id,
      reply(200, { processed: 4 }, { "x-run-outcome": "COMPLETED" }),
    );
    const shown = await dialog();
    expect(shown.getByRole("note")).toHaveTextContent(warning);
    expect(shown.getByRole("button", { name: "Run it" })).toBeDisabled();
    type(/to confirm/, word);
    await confirm("Run it");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(runJobSchema.parse(sent()[0].body)).toMatchObject({
      jobId: id,
      confirm: word,
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it("keeps the dialog and the same key when it is already running", async () => {
    await ask("ops-digest", refusal("LOCKED", "It is running now."));
    await confirm("Run it");
    expect(await screen.findByText("It is running now.")).toBeInTheDocument();
    await confirm("Run it");
    await waitFor(() => expect(sent()).toHaveLength(2));
    const [first, second] = sent().map((r) => r.body.idempotencyKey);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });

  it("tells a stand-down apart from a failure", async () => {
    await ask(
      "ops-digest",
      reply(409, { error: "The site is closed." }, { "x-run-outcome": "HELD" }),
    );
    await confirm("Run it");
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][0]).toMatchObject({
      description: "The site is closed.",
    });
    expect(toast.mock.calls[0][0]).not.toMatchObject({
      variant: "destructive",
    });
  });

  it("names the earnings somebody has to recover by hand", async () => {
    await ask(
      "ops-digest",
      reply(200, { alreadyPaidCount: 2 }, { "x-run-outcome": "COMPLETED" }),
    );
    await confirm("Run it");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: "Recover each one by hand." }),
      ),
    );
  });
});

describe("the money check", () => {
  const report = (status: string, isBalanced: boolean) => ({
    [BOOKS]: {
      ledgerReport: {
        id: "r-1",
        runAt: ago(60),
        isBalanced,
        scope: "full",
        status,
      },
    },
  });

  it.each([
    ["COMPLETED", true, "The books add up"],
    ["COMPLETED", false, "The books don’t add up"],
    ["FAILED", false, "The check didn’t finish"],
    ["RUNNING", false, "The check is still going"],
  ])("%s, balanced %s, reads as %s", async (status, balanced, says) => {
    openJobs("problems", {}, report(status, balanced));
    expect(await screen.findByText(says)).toBeInTheDocument();
  });

  it.each([
    [500, true, "Checked 500. There may be more, so run it again"],
    // A short batch can have run out of time, so it is not called all of them.
    [1, false, "Checked 1"],
  ])(
    "says a check of %s, full %s, looked at that many",
    async (processed, full, title) => {
      openJobs(
        "problems",
        {},
        {
          ...report("COMPLETED", true),
          [`POST ${BOOKS}/ledgers`]: {
            job: "ledgers",
            batch: { processed, limit: 500, full },
          },
        },
      );
      press("Check now", await row("The books add up"));
      expect(
        (await dialog()).getByText(/wallet that doesn’t match is frozen/),
      ).toBeInTheDocument();
      type("Reason", "a payout looked wrong");
      await confirm("Check now");
      await waitFor(() => expect(toast).toHaveBeenCalledWith({ title }));
      expect(sent()[0].body).toEqual({ reason: "a payout looked wrong" });
    },
  );
});

const emailView = (over: Partial<SendingStopView> = {}): SendingStopView => ({
  stop: null,
  usage: [{ window: "monthly", used: 1_240, limit: 50_000 }],
  heldTiers: [],
  waiting: 0,
  limits: [
    { window: "monthly", inForce: 50_000, read: 50_000, plan: 50_000 },
    { window: "daily", inForce: null, read: null, plan: null },
  ],
  limitsFrom: "resend",
  usageReadAt: ago(5),
  reserveOff: false,
  planSetBy: null,
  ...over,
});

describe("email limits", () => {
  const LIMIT = "/api/admin/system-jobs/email-plan-limit";

  it("are saved as numbers, an empty one as none, and text is refused before it is sent", async () => {
    serve({ [`POST ${LIMIT}`]: {} });
    renderConsole(<EmailPanel view={emailView()} />);
    expect(
      screen.getByText("1,240 of 50,000 sent this month"),
    ).toBeInTheDocument();
    press("Change limits");
    expect((await dialog()).getByRole("note")).toHaveTextContent(
      /sign-in emails too/,
    );
    type("Reason", "we moved to a bigger plan");
    type("Emails in a month", "lots");
    await confirm("Save the limits");
    expect(await screen.findByText(/Enter a whole number/)).toBeInTheDocument();
    expect(sent()).toHaveLength(0);
    type("Emails in a month", "1,00,000");
    await confirm("Save the limits");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({
      monthlyLimit: 100_000,
      reason: "we moved to a bigger plan",
    });
    expect(bodyOf(planLimit).safeParse(sent()[0].body).success).toBe(true);
  });
});

describe("the notices above everything", () => {
  const show = (props: Parameters<typeof SystemHealthBanners>[0]) =>
    renderConsole(<SystemHealthBanners {...props} />);
  const running = { value: "netlify", netlifyTickerRuns: true };

  it("say nothing while jobs run and email goes out, or when neither could be read", () => {
    const { container } = show({ fleet: running, emailStop: emailView() });
    expect(container).toBeEmptyDOMElement();
    expect(show({ fleet: null }).container).toBeEmptyDOMElement();
  });

  it("say that jobs are paused, or what the switch says", () => {
    show({ fleet: { value: "paused-prelaunch", netlifyTickerRuns: false } });
    expect(screen.getByText(/Jobs are paused/)).toBeInTheDocument();
    show({ fleet: { value: "vercel", netlifyTickerRuns: false } });
    expect(screen.getByText(/the switch says “vercel”/)).toBeInTheDocument();
  });

  it("say that email is stopped, until when, and whether our own limit stopped it", () => {
    show({
      fleet: running,
      emailStop: emailView({
        waiting: 12,
        stop: {
          until: "2026-12-20T00:00:00.000Z",
          reason: "MONTHLY_QUOTA",
          fromLimit: true,
        },
      }),
    });
    expect(screen.getByText(/No email goes out until/)).toHaveTextContent(
      /12 emails.*Raise the limit/,
    );
  });

  it("warn that nothing is kept back for sign-in emails while no limit is known", () => {
    show({ fleet: running, emailStop: emailView({ reserveOff: true }) });
    expect(screen.getByText(/Set the limit in Problems/)).toBeInTheDocument();
  });
});

const BACKLOG = "/api/admin/system-jobs/backlog";
const item = (id: string, over: object = {}) => ({
  id,
  state: `Stuck: ${id}`,
  ageMs: 3 * 3_600_000,
  attempts: null,
  lastError: null,
  links: [],
  ...over,
});
const queue = (key: string, items: object[] | null, over: object = {}) => ({
  key,
  label: `List ${key}`,
  todo: "Look at each one.",
  runbookUrl: null,
  deadline: false,
  items: items && { total: items.length, page: 1, rows: items },
  ...over,
});
const openStuck = (
  queues: object[],
  routes: object = {},
  role: "ADMIN" | "STAFF" = "ADMIN",
) => {
  serve({ [BACKLOG]: { queues, pageSize: 25 }, ...routes });
  renderConsole(<SystemBacklog />, { role });
};

describe("what got stuck", () => {
  it("shows only the lists that hold something, and one that could not be read", async () => {
    openStuck([
      queue(
        "disputesDue",
        [
          item("d-1", {
            ageMs: -5 * 3_600_000,
            attempts: 2,
            lastError: "timed out",
          }),
        ],
        { deadline: true },
      ),
      queue("emailRetries", []),
      queue("webhookEvents", null),
    ]);
    const stuck = await row("Stuck: d-1");
    expect(stuck.getByText(/5 hours left · tried 2 times/)).toBeInTheDocument();
    expect(stuck.getByText("“timed out”")).toBeInTheDocument();
    expect(screen.queryByText("List emailRetries")).toBeNull();
    expect(
      screen.getByText("This list could not be read. The others are fine."),
    ).toBeInTheDocument();
  });

  it("says nothing is stuck only when the read worked", async () => {
    openStuck([queue("emailRetries", [])]);
    expect(await screen.findByText("Nothing is stuck")).toBeInTheDocument();
    openStuck([], { [BACKLOG]: reply(500, {}) });
    expect(
      await screen.findByText("Stuck work could not be loaded"),
    ).toBeInTheDocument();
  });

  it("tries a payment message again, by its own route", async () => {
    openStuck(
      [
        queue("webhookEvents", [
          item("wh-1", {
            action: { kind: "webhookRequeue", webhookEventId: "wh-1" },
          }),
        ]),
      ],
      { "POST /api/admin/webhook-events/wh-1/requeue": {} },
    );
    press("Try again", await row("Stuck: wh-1"));
    type("Reason", "the site was slow");
    await confirm("Try again");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({ reason: "the site was slow" });
  });

  const emails = queue("emailRetries", [
    ...["e-1", "e-2", "e-3"].map((id) =>
      item(id, { action: { kind: "emailRetry", emailId: id } }),
    ),
    // Its route would refuse this one, so nothing is offered on it.
    item("e-secret", { note: "It holds a one-time link." }),
  ]);
  const MAIL = "/api/admin/failed-emails";

  it("sends all again but the ones that can't go, and leaves out the one that blocks", async () => {
    let tries = 0;
    openStuck([emails], {
      [`POST ${MAIL}`]: () =>
        tries++ === 0
          ? reply(409, { error: "It was sent since.", failedEmailId: "e-2" })
          : { requeued: 2 },
    });
    expect(
      (await row("Stuck: e-secret")).queryByRole("button", { name: /Send/ }),
    ).toBeNull();
    press("Send all again");
    type("Reason", "Resend was down");
    await confirm("Send them");
    expect(
      await screen.findByText(/None went\. It was sent since\./),
    ).toBeInTheDocument();
    await confirm("Send them");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "2 emails in line to go again",
      }),
    );
    expect(sent().map((r) => r.body.ids)).toEqual([
      ["e-1", "e-2", "e-3"],
      ["e-1", "e-3"],
    ]);
  });

  const parked = (over: object) =>
    queue("parkedCaptures", [
      item("pay_Parked01", {
        action: {
          kind: "parkedCaptureRefund",
          gatewayPaymentId: "pay_Parked01",
          heldText: "₹12,000.00",
          step: "first_attempt",
          confirmWord: "REFUND",
          ...over,
        },
      }),
    ]);
  const PARKED = "/api/admin/refunds/parked-capture";
  const parkedBody = z
    .object({ ...parkedCaptureRefundBody, ...typedConfirmShape })
    .extend({ reason: opsReasonSchema })
    .strict();

  it("refunds a payment nothing could take with REFUND typed, naming what Razorpay was asked for", async () => {
    openStuck([parked({})], {
      [`POST ${PARKED}`]: {
        result: { amountMinor: 1_200_000, currency: "INR" },
      },
    });
    press("Refund it", await row("Stuck: pay_Parked01"));
    expect((await dialog()).getByRole("note")).toHaveTextContent(
      /goes back to the card or UPI it came from\. It can’t be undone/,
    );
    type("Reason", "no order behind it");
    type(/to confirm/, "REFUND");
    await confirm("Refund ₹12,000.00");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "Refund of ₹12,000.00 sent to Razorpay",
      }),
    );
    expect(parkedBody.safeParse(sent()[0].body).success).toBe(true);
    await waitFor(() => expect(reads(BACKLOG)).toHaveLength(2));
  });

  it("sends an unanswered refund again as the same request, and offers nothing while one is on its way", async () => {
    openStuck([parked({ step: "resend_attempt", confirmWord: undefined })], {
      [`POST ${PARKED}`]: refusal(
        "GATEWAY_UNANSWERED",
        "Razorpay did not answer.",
        502,
      ),
    });
    press("Send it again", await row("Stuck: pay_Parked01"));
    expect(
      (await dialog()).getByText(/can’t be refunded twice/),
    ).toBeInTheDocument();
    type("Reason", "it timed out");
    await confirm("Send ₹12,000.00 again");
    expect(
      await screen.findByText("Razorpay did not answer."),
    ).toBeInTheDocument();
  });

  it("offers nothing on a refund Razorpay still has", async () => {
    openStuck([parked({ step: "waiting" })]);
    expect(
      (await row("Stuck: pay_Parked01")).getByRole("button", {
        name: "Refund it",
      }),
    ).toBeDisabled();
  });
});

describe("outages", () => {
  const INCIDENTS = "/api/admin/incidents";
  const REACH = "/api/admin/incidents/affected";
  const incident = {
    id: "inc-1",
    startsAt: "2026-12-01T10:00:00.000Z",
    endsAt: "2026-12-01T11:00:00.000Z",
    reason: "Calls dropped",
    declaredBy: "Asha",
    createdAt: "2026-12-01T12:00:00.000Z",
    enumeratedAt: "2026-12-01T12:05:00.000Z",
    reportedAt: null,
    settledAt: null,
    remedies: { due: 1, done: 4, rebooked: 0, failed: 12 },
    failedRemedies: [
      { id: "m-1", kind: "REFUND_NOW", paymentId: "pay-1", error: "refused" },
      { id: "m-2", kind: "TRIAL_REOFFER", paymentId: null, error: "" },
    ],
  };
  const list = (incidents: object[]) => ({
    incidents,
    total: incidents.length,
    page: 1,
    pageSize: 20,
    suggestions: [
      {
        startsAt: "2026-12-02T10:00:00.000Z",
        endsAt: "2026-12-02T11:00:00.000Z",
        signals: 9,
      },
    ],
  });
  const open = (routes: object, canDeclare = true) => {
    serve(routes as Record<string, unknown>);
    renderConsole(<IncidentsTab canDeclare={canDeclare} />);
  };

  it("say how people were put right, and each one still left with its payment", async () => {
    open({ [INCIDENTS]: list([incident]) });
    const past = await row("Calls dropped");
    expect(
      past.getByText(
        /4 put right, 1 on the way, 12 need a person · added by Asha/,
      ),
    ).toBeInTheDocument();
    const refundLine = past.getByText(/The refund didn’t go: refused/);
    expect(
      within(refundLine).getByRole("link", { name: "Open the payment" }),
    ).toHaveAttribute("href", "/dashboard/admin/payments/pay-1");
    expect(past.getByText("A new trial didn’t go")).toBeInTheDocument();
    expect(past.getByText("These are the oldest 2 of 12.")).toBeInTheDocument();
  });

  it("can be read but not added by a viewer who may not refund people", async () => {
    open({ [INCIDENTS]: list([{ ...incident, failedRemedies: [] }]) }, false);
    await row("Calls dropped");
    expect(
      screen.queryByRole("button", { name: /Add one|Say it|Finish/ }),
    ).toBeNull();
    expect(
      screen.getByText(/Only an admin can say there was an outage/),
    ).toBeInTheDocument();
  });

  it("count what a suggested time would undo before REFUND can send it", async () => {
    open({
      [INCIDENTS]: list([]),
      [REACH]: {
        sessions: 3,
        learners: 5,
        byKind: { CONSULTATION: 1, CLASS: 2 },
        capped: false,
      },
      [`POST ${INCIDENTS}`]: {},
    });
    press("Say it was one", await row(/9 signs that something broke/));
    const shown = await dialog();
    expect(shown.getByRole("note")).toHaveTextContent(
      /consultation or a paid trial goes back 48 hours after that.*can’t be undone or edited/,
    );
    type("What broke", "calls dropped for everyone");
    type(/to confirm/, "REFUND");
    expect(
      await shown.findByText("1 consultation, 2 classes"),
    ).toBeInTheDocument();
    // The job counts again, so the figures never name what the button does.
    expect(shown.getByText("About 3")).toBeInTheDocument();
    expect(shown.getByText("About 5")).toBeInTheDocument();
    await confirm("Add it");
    await waitFor(() => expect(sent()).toHaveLength(1));
    // India time on screen, the same instants on the wire.
    expect(sent()[0].body).toMatchObject({
      startsAt: "2026-12-02T10:00:00.000Z",
      endsAt: "2026-12-02T11:00:00.000Z",
      confirm: "REFUND",
    });
    expect(bodyOf(declare).safeParse(sent()[0].body).success).toBe(true);
  });

  it("call both figures a floor when there were too many to count", async () => {
    open({
      [INCIDENTS]: list([]),
      [REACH]: {
        sessions: 5_000,
        learners: 4_800,
        byKind: { CONSULTATION: 5_000 },
        capped: true,
      },
    });
    press("Say it was one", await row(/9 signs that something broke/));
    const shown = await dialog();
    expect(await shown.findByText("5,000 or more")).toBeInTheDocument();
    expect(shown.getByText("4,800 or more")).toBeInTheDocument();
  });

  it("can't be added while the count is unknown or the time is refused, and forget the word when the time changes", async () => {
    open({
      [INCIDENTS]: list([]),
      [REACH]: refusal("INVALID_WINDOW", "It has to be over.", 400),
    });
    await row(/9 signs/);
    press("Add one");
    const shown = await dialog();
    expect(shown.getByText(/start in the last 7 days/)).toBeInTheDocument();
    type("From (India time)", "2026-12-02T10:00");
    type("Until", "2026-12-02T11:00");
    type("What broke", "calls dropped");
    type(/to confirm/, "REFUND");
    expect(await shown.findByText("It has to be over.")).toBeInTheDocument();
    expect(shown.getByRole("button", { name: "Add it" })).toBeDisabled();
    fireEvent.change(shown.getByLabelText("Until"), {
      target: { value: "2026-12-02T11:30" },
    });
    expect(shown.getByLabelText(/to confirm/)).toHaveValue("");
  });

  it("are finished with REFUND typed, and stay open when someone else is on it", async () => {
    open({
      [INCIDENTS]: list([incident]),
      [`POST ${INCIDENTS}/inc-1/settle`]: refusal(
        "BUSY",
        "It is being finished.",
      ),
    });
    press("Finish it", await row("Calls dropped"));
    expect((await dialog()).getByRole("note")).toHaveTextContent(
      /still inside its 48 hours goes out when they are over/,
    );
    expect(
      (await dialog()).getByText("1 on the way, 12 to try again"),
    ).toBeInTheDocument();
    type("Reason", "the bank is back");
    type(/to confirm/, "REFUND");
    await confirm("Finish it");
    expect(
      await screen.findByText("It is being finished."),
    ).toBeInTheDocument();
    expect(bodyOf(settle).safeParse(sent()[0].body).success).toBe(true);
  });

  it("say a failed read failed", async () => {
    open({ [INCIDENTS]: reply(500, {}) });
    expect(
      await screen.findByText("Outages could not be loaded"),
    ).toBeInTheDocument();
    expect(screen.queryByText("No outages")).toBeNull();
  });
});
