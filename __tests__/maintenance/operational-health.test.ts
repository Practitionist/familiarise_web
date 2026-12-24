/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { GET } from "../../app/api/health/jobs/route";
import {
  assessOperationalCompletions,
  OPERATIONAL_COMPLETION_REQUIREMENTS,
} from "../../lib/cron/operational-health";
import { checkJobCoverage } from "../../lib/cron/job-coverage";
import {
  unknownReleaseLag,
  type ReleaseLag,
} from "../../lib/observability/release-lag";
import {
  dueTargets,
  maxSlotGapMinutes,
  TARGETS,
  type Target,
} from "../../lib/cron/schedule";

vi.mock("../../lib/cron/cleanup-route", () => ({
  bearerMatches: (header: string | null, secret: string) =>
    header === `Bearer ${secret}`,
}));
const mockFindFirst = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => null),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    systemJobExecution: {
      groupBy: vi.fn(),
      findMany: vi.fn(async () => []),
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
    },
    $queryRaw: vi.fn(async () => []),
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));
const mockTransaction = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => {
    throw new Error("pool timeout");
  }),
);
vi.mock(
  "@/lib/cron/scheduling-ages",
  async () =>
    await vi.importActual<typeof import("../fixtures/scheduling-ages-idle")>(
      "../fixtures/scheduling-ages-idle",
    ),
);
import {
  NO_SCHEDULING_AGES,
  schedulingAgesFound,
} from "../fixtures/scheduling-ages-idle";
import prisma from "../../lib/prisma";
const groupBy = vi.mocked(prisma.systemJobExecution.groupBy, { deep: true });
const queryRaw = vi.mocked(prisma.$queryRaw, { deep: true });
const now = new Date("2026-10-22T12:00:00Z");
const MINUTE_MS = 60_000;
/** The raw gauge statement's row when no money, delivery or chat queue owes anything. */
const SQL_GAUGES_IDLE = {
  refundsOwed: 0,
  payoutsStuck: 0,
  dunningNotices: 0,
  disputesDue: 0,
  webhookEvents: 0,
  emailRetries: 0,
  notificationRetries: 0,
  chatMarks: 0,
  chatDirty: 0,
};
const originalEnvironment = process.env;

beforeEach(() => {
  vi.clearAllMocks();
  process.env = {
    ...originalEnvironment,
    CRON_SECRET: "test",
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production",
  };
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  process.env = originalEnvironment;
});
const request = (secret = "test") =>
  new NextRequest("https://app.test/api/health/jobs", {
    headers: { authorization: `Bearer ${secret}` },
  });
const paging = OPERATIONAL_COMPLETION_REQUIREMENTS.filter(
  (job) => job.tier === "paging",
);
const requirementFor = (target: Target) =>
  OPERATIONAL_COMPLETION_REQUIREMENTS.find((job) => job.target === target)!;
const minutesAgo = (minutes: number) =>
  new Date(now.getTime() - minutes * MINUTE_MS);
/** Every paging job's newest run, one minute inside its budget unless overridden. */
const groupRows = (overrides: Record<string, Date> = {}) =>
  paging.map((job) => ({
    jobName: job.jobName,
    status: "COMPLETED",
    _max: {
      endedAt: overrides[job.jobName] ?? minutesAgo(job.maxAgeMinutes - 1),
    },
  }));

/** The longest observed gap between consecutive dispatches of each target. */
function observedGaps(fromUtc: number, toUtc: number): Map<Target, number> {
  const last = new Map<Target, number>();
  const gaps = new Map<Target, number>();
  for (let t = fromUtc; t < toUtc; t += 5 * MINUTE_MS) {
    for (const name of dueTargets(new Date(t))) {
      const previous = last.get(name);
      if (previous !== undefined) {
        gaps.set(
          name,
          Math.max(gaps.get(name) ?? 0, (t - previous) / MINUTE_MS),
        );
      }
      last.set(name, t);
    }
  }
  return gaps;
}

describe("freshness requirements derived from the schedule", () => {
  // Long enough to cross each weekly, monthly and quarterly window twice. Walked during
  // collection, so the walk does not count against a test's timeout.
  const gaps = observedGaps(Date.UTC(2027, 0, 1), Date.UTC(2027, 9, 7));

  it("covers every target once, under its live job name, with a tier", () => {
    const violations = checkJobCoverage({ registrySlugs: [...TARGETS] });
    expect(violations).toEqual([]);
    expect(
      OPERATIONAL_COMPLETION_REQUIREMENTS.map((job) => job.target),
    ).toEqual([...TARGETS]);
  });

  it("gives every target, windowed ones included, a budget above its longest dispatch gap", () => {
    for (const job of OPERATIONAL_COMPLETION_REQUIREMENTS) {
      const observed = gaps.get(job.target);
      expect([job.target, maxSlotGapMinutes(job.target)]).toEqual([
        job.target,
        observed,
      ]);
      expect(job.maxAgeMinutes).toBeGreaterThan(observed ?? Infinity);
    }
    expect(requirementFor("tds-return-draft").maxAgeMinutes).toBeGreaterThan(
      91 * 24 * 60,
    );
  });
});

describe("operational absence checks", () => {
  it("publishes completed, partial, idle and config-skip evidence apart; any of the first three is activity", () => {
    const job = requirementFor("appointment-reminders");
    const others = groupRows()
      .filter((row) => row.jobName !== job.jobName)
      .map((row) => ({ jobName: row.jobName, endedAt: row._max.endedAt }));
    const report = assessOperationalCompletions({
      completions: others,
      partials: [{ jobName: job.jobName, endedAt: minutesAgo(3) }],
      idleSkips: [{ jobName: job.jobName, endedAt: minutesAgo(8) }],
      now,
    });
    expect(
      report.jobs.find((row) => row.jobName === job.jobName),
    ).toMatchObject({
      overdue: false,
      lastActivityAt: minutesAgo(3).toISOString(),
      lastCompletedAt: null,
      lastPartialAt: minutesAgo(3).toISOString(),
      lastIdleAt: minutesAgo(8).toISOString(),
      lastConfigSkipAt: null,
    });
  });

  it("reports a job stale once its last run is older than its budget, and fresh within it", () => {
    const job = requirementFor("appointment-reminders");
    const completions = groupRows().map((row) => ({
      jobName: row.jobName,
      endedAt: row._max.endedAt,
    }));
    expect(assessOperationalCompletions({ completions, now }).healthy).toBe(
      true,
    );
    const later = new Date(now.getTime() + 2 * MINUTE_MS);
    const report = assessOperationalCompletions({ completions, now: later });
    expect(report.healthy).toBe(false);
    expect(
      report.jobs.find((row) => row.jobName === job.jobName),
    ).toMatchObject({ overdue: true, tier: "paging" });
  });

  it("lets an overdue watched job redden the report without failing health", () => {
    const report = assessOperationalCompletions({
      completions: groupRows().map((row) => ({
        jobName: row.jobName,
        endedAt: row._max.endedAt,
      })),
      now,
    });
    expect(report.healthy).toBe(true);
    expect(
      report.jobs.find((job) => job.jobName === "prune-audit-logs"),
    ).toMatchObject({ tier: "watched", overdue: true });
  });

  it("refuses unauthorized reads before querying", async () => {
    expect((await GET(request("wrong"))).status).toBe(401);
    expect(groupBy).not.toHaveBeenCalled();
  });

  it("refuses a bearer that only the removed VERCEL_CRON_SECRET would have accepted", async () => {
    delete process.env.CRON_SECRET;
    process.env.VERCEL_CRON_SECRET = "legacy-secret";
    expect((await GET(request("legacy-secret"))).status).toBe(401);
    expect(groupBy).not.toHaveBeenCalled();
  });

  it("answers 200 when every paging job ran within its budget, reading each only that far back", async () => {
    groupBy.mockResolvedValueOnce(groupRows());
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const where = groupBy.mock.calls[0][0].where;
    expect(where?.environment).toBe("production");
    const reminders = requirementFor("appointment-reminders");
    expect(where?.AND).toEqual(
      expect.arrayContaining([
        {
          OR: expect.arrayContaining([
            {
              jobName: reminders.jobName,
              startedAt: { gte: minutesAgo(reminders.maxAgeMinutes) },
            },
          ]),
        },
      ]),
    );
    const body = await response.json();
    expect(body.healthy).toBe(true);
    expect(
      body.jobs.every((job: { tier: string }) => job.tier === "paging"),
    ).toBe(true);
  });

  it("answers 503 naming the stale paging job", async () => {
    const job = requirementFor("auth-tokens");
    groupBy.mockResolvedValueOnce(
      groupRows({ [job.jobName]: minutesAgo(job.maxAgeMinutes + 1) }),
    );
    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.healthy).toBe(false);
    expect(
      body.jobs.filter((row: { overdue: boolean }) => row.overdue),
    ).toEqual([expect.objectContaining({ jobName: "cleanup-auth-tokens" })]);
  });

  describe("a job a release has just added", () => {
    const added = requirementFor("appointment-reminders");
    const DAY = 24 * 60;
    afterEach(() => {
      // A probe that stops early leaves its later answers queued.
      groupBy.mockReset();
      queryRaw.mockReset().mockResolvedValue([]);
      mockFindFirst.mockReset().mockResolvedValue(null);
    });
    /** Every other job ran; this one has no run row unless `ranEver`. */
    const probe = async (
      listedMinutesAgo: number | null,
      { ranEver = false, newestTick = "sha-2" } = {},
    ) => {
      process.env.BUILD_SHA = "sha-2";
      groupBy
        .mockResolvedValueOnce(
          groupRows().filter((row) => row.jobName !== added.jobName),
        )
        .mockResolvedValueOnce(ranEver ? [{ jobName: added.jobName }] : []);
      queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(
        listedMinutesAgo === null
          ? []
          : [
              {
                target: added.target,
                firstListedAt: minutesAgo(listedMinutesAgo),
              },
            ],
      );
      mockFindFirst.mockResolvedValueOnce({
        result: { appRelease: newestTick },
      });
      const response = await GET(request());
      const body = await response.json();
      const verdict = body.jobs.find(
        (row: { jobName: string }) => row.jobName === added.jobName,
      );
      return {
        status: response.status,
        pending: verdict.pending,
        overdue: verdict.overdue,
      };
    };

    it("is pending, not overdue, for one budget from its first listing", async () => {
      expect(await probe(added.maxAgeMinutes)).toEqual({
        status: 200,
        pending: true,
        overdue: false,
      });
    });

    it("pages once that budget passes", async () => {
      expect(await probe(added.maxAgeMinutes + 1)).toMatchObject({
        status: 503,
        overdue: true,
      });
    });

    it("still pages a month after it was first listed", async () => {
      expect(await probe(30 * DAY)).toMatchObject({ status: 503 });
    });

    it("is pending until its release's first tick", async () => {
      expect(await probe(null, { newestTick: "sha-1" })).toMatchObject({
        status: 200,
        pending: true,
      });
    });

    it("is overdue when its release has ticked without listing it", async () => {
      expect(await probe(null)).toMatchObject({ status: 503, overdue: true });
    });

    it("is overdue once it has ever run, even if every run failed", async () => {
      expect(await probe(1, { ranEver: true })).toMatchObject({
        status: 503,
        overdue: true,
      });
    });
  });

  it("counts an idle skip and a config skip as evidence the job ran", async () => {
    const idleJob = requirementFor("appointment-reminders");
    const skippedJob = requirementFor("irp-uploader");
    groupBy.mockResolvedValueOnce([
      ...groupRows().filter(
        (row) =>
          row.jobName !== idleJob.jobName && row.jobName !== skippedJob.jobName,
      ),
      {
        jobName: skippedJob.jobName,
        status: "CANCELLED",
        _max: { endedAt: minutesAgo(30) },
      },
    ]);
    queryRaw.mockResolvedValueOnce([
      { target: idleJob.target, endedAt: minutesAgo(5), skips: 3 },
    ]);
    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(
      body.jobs.find(
        (row: { jobName: string }) => row.jobName === skippedJob.jobName,
      ),
    ).toMatchObject({ overdue: false, lastCompletedAt: null });
    expect(
      body.jobs.find(
        (row: { jobName: string }) => row.jobName === idleJob.jobName,
      ),
    ).toMatchObject({
      lastCompletedAt: null,
      lastIdleAt: minutesAgo(5).toISOString(),
    });
  });

  it("publishes the queue gauges with their sample time, and unknown when the sample fails, without changing health", async () => {
    groupBy.mockResolvedValue(groupRows());
    const unknown = await (await GET(request())).json();
    expect(unknown.healthy).toBe(true);
    expect(unknown.backlog).toEqual({ status: "unknown", sampledAt: null });

    const ages = {
      refundsOwed: 2 * 60 * 60,
      payoutsStuck: 0,
      dunningNotices: 0,
      disputesDue: 0,
      webhookEvents: 0,
      emailRetries: 0,
      notificationRetries: 0,
      chatMarks: 0,
      chatDirty: 0,
    };
    mockTransaction.mockImplementationOnce(async (...args: unknown[]) => {
      const fn = args[0] as (tx: unknown) => Promise<unknown>;
      return fn({
        $queryRaw: async (sql: unknown) => (Array.isArray(sql) ? [] : [ages]),
        payment: { findFirst: async () => null },
      });
    });
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect((await response.json()).backlog).toEqual({
      status: "sampled",
      sampledAt: now.toISOString(),
      ages: { ...ages, parkedCaptures: 0, ...NO_SCHEDULING_AGES },
      overLimit: ["refundsOwed"],
      notRead: [],
    });
  });

  it("lists a scheduling gauge past its limit beside the money gauges", async () => {
    groupBy.mockResolvedValue(groupRows());
    const scheduling = {
      ...NO_SCHEDULING_AGES,
      unpaidTrialHolds: 2 * 60 * 60,
      accessRevocations: 2 * 60 * 60,
    };
    schedulingAgesFound.current = scheduling;
    mockTransaction.mockImplementationOnce(async (...args: unknown[]) => {
      const fn = args[0] as (tx: unknown) => Promise<unknown>;
      return fn({
        $queryRaw: async (sql: unknown) =>
          Array.isArray(sql) ? [] : [SQL_GAUGES_IDLE],
        payment: { findFirst: async () => null },
      });
    });
    const { backlog } = await (await GET(request())).json();
    schedulingAgesFound.current = NO_SCHEDULING_AGES;

    expect(backlog.ages).toMatchObject(scheduling);
    // Two hours is past the one-hour limit of a 15-minute sweep, and at the limit of a half-hourly one.
    expect(backlog.overLimit).toEqual(["unpaidTrialHolds"]);
  });

  it("names a scheduling gauge that was not read as unknown: neither a zero nor over its limit", async () => {
    groupBy.mockResolvedValue(groupRows());
    schedulingAgesFound.current = { unpaidTrialHolds: 2 * 60 * 60 };
    mockTransaction.mockImplementationOnce(async (...args: unknown[]) => {
      const fn = args[0] as (tx: unknown) => Promise<unknown>;
      return fn({
        $queryRaw: async (sql: unknown) =>
          Array.isArray(sql) ? [] : [SQL_GAUGES_IDLE],
        payment: { findFirst: async () => null },
      });
    });
    const response = await GET(request());
    // Parsed here: `Response.json()` builds objects in another VM realm, which strict equality rejects.
    const { backlog } = JSON.parse(await response.text());
    schedulingAgesFound.current = NO_SCHEDULING_AGES;

    expect(response.status).toBe(200);
    expect(backlog.status).toBe("sampled");
    expect(backlog.ages).toStrictEqual({
      ...SQL_GAUGES_IDLE,
      parkedCaptures: 0,
      unpaidTrialHolds: 2 * 60 * 60,
    });
    expect(backlog.overLimit).toEqual(["unpaidTrialHolds"]);
    expect(backlog.notRead).toEqual([
      "rescheduleProposals",
      "checkoutHolds",
      "staleRequests",
      "accessRevocations",
      "sessionOutcomes",
    ]);
  });

  it("uses the server environment when the public environment is absent", async () => {
    delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
    process.env.SENTRY_ENVIRONMENT = "development";
    groupBy.mockResolvedValueOnce([]);
    await GET(request());
    expect(groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          environment: "development",
        }),
      }),
    );
  });

  it.each([undefined, ""])(
    "refuses unconfigured environment %j before querying",
    async (environment) => {
      if (environment === undefined) {
        delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
      } else {
        process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = environment;
      }
      delete process.env.SENTRY_ENVIRONMENT;
      const response = await GET(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        healthy: false,
        error: "JOB_ENVIRONMENT_UNCONFIGURED",
      });
      expect(groupBy).not.toHaveBeenCalled();
    },
  );

  it("history read failure is unavailable, not healthy or never-run", async () => {
    groupBy.mockRejectedValueOnce(new Error("database unavailable"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("JOB_HISTORY_UNAVAILABLE");
  });
});

describe("digest verdicts on the probe", () => {
  /** The newest completed digest row. */
  const digestRow = (releaseLag: ReleaseLag = unknownReleaseLag("test")) => ({
    result: {
      environment: "production",
      summary: {
        success: true,
        heartbeat: "pinged",
        headline: "All clear",
        newItems: 0,
        standingItems: 0,
        unavailableSections: [],
        releaseLag,
      },
    },
  });

  /** Config-skip rows answered by where: the exact rows the verdicts were dated from, or the last day's list. */
  const skipRows = (
    rows: Array<{ jobName: string; at: Date; reason: string }>,
  ) =>
    vi
      .mocked(prisma.systemJobExecution.findMany, { deep: true })
      .mockImplementation((async (args: {
        where: Prisma.SystemJobExecutionWhereInput;
      }) => {
        const exact = args.where.OR as
          Array<{ jobName: string; endedAt: Date }> | undefined;
        const since = (args.where.createdAt as { gte?: Date } | undefined)?.gte;
        return rows
          .filter((row) =>
            exact
              ? exact.some(
                  (o) =>
                    o.jobName === row.jobName &&
                    o.endedAt.getTime() === row.at.getTime(),
                )
              : !since || row.at >= since,
          )
          .map((row) => ({
            jobName: row.jobName,
            createdAt: row.at,
            result: { reason: row.reason },
          }));
      }) as never);

  /** Every paging job completed in budget except `jobName`, whose newest config skip is `skippedAt`. */
  const probe = async (opts: {
    keyId: string;
    target: Target;
    reason: string;
    skippedAt: Date;
    completedAt?: Date;
  }) => {
    process.env.RAZORPAY_KEY_ID = opts.keyId;
    const { jobName } = requirementFor(opts.target);
    groupBy.mockResolvedValueOnce([
      ...groupRows().filter((row) => row.jobName !== jobName),
      { jobName, status: "CANCELLED", _max: { endedAt: opts.skippedAt } },
      ...(opts.completedAt
        ? [
            {
              jobName,
              status: "COMPLETED",
              _max: { endedAt: opts.completedAt },
            },
          ]
        : []),
    ]);
    skipRows([{ jobName, at: opts.skippedAt, reason: opts.reason }]);
    mockFindFirst.mockResolvedValueOnce(digestRow());
    return GET(request());
  };

  it("answers 503 at once with live keys and an unexpected paging skip, which an idle skip does not clear", async () => {
    const job = requirementFor("sentry-ingest-canary");
    queryRaw.mockResolvedValueOnce([
      { target: job.target, endedAt: minutesAgo(5), skips: 1 },
    ]);
    const response = await probe({
      keyId: "rzp_live_x",
      target: "sentry-ingest-canary",
      reason: "SENTRY_STATS_TOKEN not configured",
      skippedAt: minutesAgo(30),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      healthy: false,
      reasons: ["STANDING_CONFIG_SKIP"],
      standingConfigSkips: [
        {
          jobName: job.jobName,
          tier: "paging",
          reason: "SENTRY_STATS_TOKEN not configured",
          lastSeenAt: minutesAgo(30).toISOString(),
        },
      ],
    });
    // The reason read stays inside the job's own budget.
    expect(prisma.systemJobExecution.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            {
              jobName: job.jobName,
              startedAt: { gte: minutesAgo(job.maxAgeMinutes) },
              endedAt: minutesAgo(30),
            },
          ],
        }),
      }),
    );
  });

  it("answers 503 when the digest found the release lag overdue", async () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_x";
    groupBy.mockResolvedValueOnce(groupRows());
    mockFindFirst.mockResolvedValueOnce(
      digestRow({
        status: "known",
        buildSha: "abc123",
        commitsBehind: 4,
        oldestUnreleasedAt: minutesAgo(8 * 24 * 60).toISOString(),
        scheduleChangeAt: null,
        touches: [],
        truncated: false,
        overdue: true,
      }),
    );
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      healthy: false,
      reasons: ["RELEASE_LAG_OVERDUE"],
      releaseLag: { overdue: true, commitsBehind: 4 },
    });
  });

  it.each([
    [
      "test keys",
      {
        keyId: "rzp_test_x",
        target: "sentry-ingest-canary" as Target,
        reason: "SENTRY_STATS_TOKEN not configured",
        skippedAt: minutesAgo(30),
      },
    ],
    [
      "live keys and a GST job's expected skip from three days ago",
      {
        keyId: "rzp_live_x",
        target: "settle-invoice-accruals" as Target,
        reason: "PLATFORM_GSTIN not configured",
        skippedAt: minutesAgo(3 * 24 * 60),
      },
    ],
    [
      "live keys and a skip older than a later completed run",
      {
        keyId: "rzp_live_x",
        target: "sentry-ingest-canary" as Target,
        reason: "SENTRY_STATS_TOKEN not configured",
        skippedAt: minutesAgo(60),
        completedAt: minutesAgo(30),
      },
    ],
  ])("answers 200 with %s", async (_case, opts) => {
    delete process.env.PLATFORM_GSTIN;
    const response = await probe(opts);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      healthy: true,
      standingConfigSkips: [],
    });
  });
});
