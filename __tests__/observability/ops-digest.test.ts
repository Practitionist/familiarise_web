/** @vitest-environment node */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@sentry/core", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("@/lib/email/deliver", () => ({ deliver: vi.fn() }));

const now = vi.hoisted(() => new Date("2026-11-03T03:30:00Z"));
const ago = vi.hoisted(() => (ms: number) => new Date(now.getTime() - ms));
const DAY_MS = 24 * 60 * 60 * 1000;

interface GroupByArgs {
  by: string[];
  where?: { status?: unknown };
  _min?: unknown;
}

/** Bell recipients on SENT rows since the month began, as the Novu read sums them. */
let novuRunsThisMonth = vi.hoisted(() => 0);

/** The newest skip row, the streak start and its reason, when a skip is standing. */
let standingSkip: { lastSeen: Date; firstSeen: Date } | null = vi.hoisted(
  () => null,
);

const watchedFresh = await vi.hoisted(async () => {
  const { OPERATIONAL_COMPLETION_REQUIREMENTS } =
    await import("@/lib/cron/operational-health");
  return OPERATIONAL_COMPLETION_REQUIREMENTS.filter(
    (job) => job.tier === "watched",
  ).map((job) => ({
    jobName: job.jobName,
    status: "COMPLETED",
    _max: { endedAt: ago(60_000) },
  }));
});

const mockDb = vi.hoisted(() => ({
  systemJobExecution: {
    groupBy: vi.fn(async (args: GroupByArgs) => {
      if (args.by.length === 2) return watchedFresh;
      if (!standingSkip) return [];
      if (args._min) {
        return [
          {
            jobName: "irp-uploader",
            _min: { startedAt: standingSkip.firstSeen },
          },
        ];
      }
      if (args.where?.status === "CANCELLED") {
        return [
          {
            jobName: "irp-uploader",
            _max: { startedAt: standingSkip.lastSeen },
          },
        ];
      }
      return [];
    }),
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () =>
      standingSkip
        ? [
            {
              jobName: "irp-uploader",
              result: { reason: "PLATFORM_GSTIN not configured" },
            },
          ]
        : [],
    ),
  },
  $queryRaw: vi.fn(async (query: { sql: string }) => {
    if (query.sql.includes('"refundsOwed"')) {
      return [
        {
          refundsOwed: 0,
          payoutsStuck: 0,
          dunningNotices: 0,
          disputesDue: 0,
          webhookEvents: 0,
          emailRetries: 0,
          notificationRetries: 0,
          chatMarks: 0,
          chatDirty: 0,
        },
      ];
    }
    if (query.sql.includes('cardinality("recipients")')) {
      return [{ runs: novuRunsThisMonth }];
    }
    if (query.sql.includes("'telemetry'")) {
      return [{ sent: 3, r402: 0, r403: 0, r5xx: 0, network: 0, other: 0 }];
    }
    return [];
  }),
  emailOutbox: {
    groupBy: vi.fn(async () => []),
    count: vi.fn(async () => 0),
    findMany: vi.fn(async () => []),
  },
  notificationOutbox: {
    count: vi.fn(async () => 0),
    findMany: vi.fn(async () => []),
  },
  webhookOutbox: {
    count: vi.fn(async () => 0),
    findMany: vi.fn(async () => []),
  },
  webhookEvent: {
    count: vi.fn(async () => 0),
    findMany: vi.fn(async () => []),
    groupBy: vi.fn(async () => []),
  },
  emailEvent: {
    aggregate: vi.fn(async function () {
      return { _max: { receivedAt: null } };
    }),
  },
  payment: {
    aggregate: vi.fn(async function () {
      return {
        _sum: { amountPaise: 0, taxAmountPaise: 0 },
      };
    }),
    findFirst: vi.fn(async () => null),
  },
  referralCreditUsage: {
    aggregate: vi.fn(async function () {
      return { _sum: { amountPaise: 0 } };
    }),
  },
  refund: {
    aggregate: vi.fn(async function () {
      return { _sum: { amountPaise: 0 } };
    }),
  },
  chatChannel: { count: vi.fn(async () => 0) },
  platformVideoConfig: { findUnique: vi.fn(async () => null) },
  meetingPresence: {
    findMany: vi.fn(async (_args?: unknown) => [] as unknown[]),
  },
  recording: {
    aggregate: vi.fn(async (_args?: unknown) => ({
      _sum: { durationInMinutes: null as number | null },
    })),
  },
  streamRevocationOutbox: {
    count: vi.fn(async (_args?: unknown) => 0),
    findMany: vi.fn(async (_args?: unknown) => [] as { id: string }[]),
    aggregate: vi.fn(async function (_args?: unknown) {
      return {
        _count: { _all: 0 },
        _min: { createdAt: null as Date | null },
      };
    }),
  },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
vi.mock(
  "@/lib/cron/scheduling-ages",
  async () =>
    await vi.importActual<typeof import("../fixtures/scheduling-ages-idle")>(
      "../fixtures/scheduling-ages-idle",
    ),
);

import * as SentryCore from "@sentry/core";
import * as SentryNext from "@sentry/nextjs";
import { deliver } from "@/lib/email/deliver";
import { runOpsDigest } from "@/lib/observability/ops-digest";
import { reportSentryError } from "@/lib/observability/report";
import {
  NO_SCHEDULING_AGES,
  schedulingAgesFound,
} from "../fixtures/scheduling-ages-idle";

const deliverMock = vi.mocked(deliver, { deep: true });
const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
const HEARTBEAT = "https://uptime.betterstack.com/api/v1/heartbeat/digest";
const originalEnv = process.env;

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.streamRevocationOutbox.count.mockResolvedValue(0);
  mockDb.streamRevocationOutbox.findMany.mockResolvedValue([]);
  standingSkip = null;
  novuRunsThisMonth = 0;
  schedulingAgesFound.current = NO_SCHEDULING_AGES;
  process.env = {
    ...originalEnv,
    BETTERSTACK_DIGEST_HEARTBEAT_URL: HEARTBEAT,
    OBSERVABILITY_ALERT_EMAIL: "ops@familiarisenow.com",
  };
  delete process.env.BETTERSTACK_API_KEY;
  delete process.env.UPSTASH_MANAGEMENT_API_KEY;
  global.fetch = fetchMock;
  deliverMock.mockResolvedValue({ success: true, staged: true });
});
afterAll(() => {
  process.env = originalEnv;
});

const run = () => runOpsDigest({ now, environment: "production" });
const sentEmail = () => deliverMock.mock.calls[0][0];

describe("daily ops digest", () => {
  it("sends an All clear digest on a quiet day, then pings the heartbeat", async () => {
    const result = await run();
    expect(result).toMatchObject({
      success: true,
      heartbeat: "pinged",
      headline: "All clear",
      unavailableSections: [],
    });
    expect(sentEmail()).toMatchObject({
      to: "ops@familiarisenow.com",
      subject: "[Familiarise] Ops digest 2026-11-03: All clear",
    });
    expect(fetchMock).toHaveBeenCalledWith(HEARTBEAT, expect.anything());
    expect(deliverMock.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0],
    );
  });

  it("shows a standing config skip with the age of its streak", async () => {
    process.env.PLATFORM_GSTIN = "06ABCDE1234F1Z5";
    standingSkip = { lastSeen: ago(60 * 60_000), firstSeen: ago(40 * DAY_MS) };
    const result = await run();
    expect(result.headline).toBe("0 new, 1 standing");
    expect(sentEmail().text).toContain(
      "Config skips: irp-uploader: PLATFORM_GSTIN not configured, 40 days (paging)",
    );
  });

  it("lists a GST job's skip as expected, not standing, while unregistered", async () => {
    delete process.env.PLATFORM_GSTIN;
    standingSkip = { lastSeen: ago(60 * 60_000), firstSeen: ago(40 * DAY_MS) };
    const result = await run();
    expect(result.headline).toBe("All clear");
    expect(sentEmail().text).toContain(
      "Expected while unregistered for GST: irp-uploader.",
    );
  });

  it.each([
    ["false", "All clear", "Expected until payouts go live"],
    ["true", "0 new, 1 standing", "Live payouts are on"],
  ])(
    "lists a live RazorpayX key with no proxy, payouts on = %s",
    async (livePayouts, headline, line) => {
      process.env.RAZORPAYX_KEY_ID = "rzp_live_payouts_key";
      delete process.env.RAZORPAYX_EGRESS_PROXY_URL;
      process.env.ENABLE_LIVE_PAYOUTS = livePayouts;
      const result = await run();
      expect(result.headline).toBe(headline);
      expect(sentEmail().text).toContain(
        `${line}: RAZORPAYX_EGRESS_PROXY_URL not configured`,
      );
    },
  );

  it("does not borrow the collection key for the proxy item once live payouts are on", async () => {
    delete process.env.RAZORPAYX_KEY_ID;
    process.env.RAZORPAY_KEY_ID = "rzp_live_key";
    delete process.env.RAZORPAYX_EGRESS_PROXY_URL;
    process.env.ENABLE_LIVE_PAYOUTS = "true";
    await run();
    expect(sentEmail().text).not.toContain(
      "RAZORPAYX_EGRESS_PROXY_URL not configured",
    );
  });

  it.each([
    [
      "a refused send",
      () =>
        deliverMock.mockResolvedValue({
          success: false,
          error: new Error("held"),
        }),
    ],
    ["a thrown send", () => deliverMock.mockRejectedValue(new Error("down"))],
  ])("pings the heartbeat's /fail on %s", async (_case, arrange) => {
    arrange();
    const result = await run();
    expect(result).toMatchObject({ success: false, heartbeat: "pinged-fail" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${HEARTBEAT}/fail`,
      expect.anything(),
    );
  });

  it("lists access revocations still owed past their retry cap, the newly crossed ones as new", async () => {
    mockDb.streamRevocationOutbox.count.mockImplementation(
      async (args?: unknown) => {
        const { where } = args as { where: { attempts: unknown } };
        return typeof where.attempts === "number" ? 1 : 3;
      },
    );
    mockDb.streamRevocationOutbox.findMany.mockResolvedValue([{ id: "rev-1" }]);
    const result = await run();
    expect(mockDb.streamRevocationOutbox.count).toHaveBeenCalledWith({
      where: {
        status: { in: ["PENDING", "RETRY", "IN_FLIGHT"] },
        kind: {
          in: [
            "SEAT_ACCESS_REVOKE",
            "REFUND_ACCESS_REVOKE",
            "ERASURE_REVOKE",
            "CONDUCT_CALL_BLOCK",
            "COLLAB_REVOKE",
            "RECORDING_STOP",
            "RECORDING_START_CHECK",
            "CLASS_VOICE_CHECK",
          ],
        },
        attempts: { gte: 6 },
      },
    });
    expect(result.headline).toBe("1 new, 0 standing");
    expect(sentEmail().text).toContain(
      "3 Stream access revocations still owed past the retry cap (1 new)",
    );
    expect(sentEmail().text).toContain("rev-1");
  });

  it("counts the collaborator revocations still owed and gives the age of the oldest", async () => {
    mockDb.streamRevocationOutbox.aggregate.mockResolvedValueOnce({
      _count: { _all: 2 },
      _min: { createdAt: new Date(now.getTime() - 3 * 86_400_000) },
    });
    const result = await run();
    expect(mockDb.streamRevocationOutbox.aggregate).toHaveBeenCalledWith({
      where: {
        kind: "COLLAB_REVOKE",
        status: {
          in: ["PENDING", "RETRY", "IN_FLIGHT", "FAILED", "DEAD_LETTER"],
        },
      },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    expect(result.headline).toBe("0 new, 1 standing");
    expect(sentEmail().text).toContain(
      "2 collaborator access revocations still owed (oldest 3 days)",
    );
  });

  it("lists a scheduling gauge past its limit under its own heading, and says so when every sweep is within limit", async () => {
    await run();
    expect(sentEmail().text).toContain(
      "Scheduling ages: Every scheduling sweep's oldest item is within limit.",
    );

    deliverMock.mockClear();
    schedulingAgesFound.current = {
      ...NO_SCHEDULING_AGES,
      unpaidTrialHolds: 3 * 3600,
      // At its two-hour limit, so not listed.
      accessRevocations: 2 * 3600,
      sessionOutcomes: 3 * 86_400,
    };
    const result = await run();
    const { text } = sentEmail();

    expect(result.headline).toBe("1 new, 1 standing");
    expect(text).toContain(
      "Scheduling ages: Unpaid trials still holding time: oldest 3 h past due (limit 1 h)",
    );
    expect(text).toContain(
      "Scheduling ages: Ended sessions without an outcome: oldest 3 days past due (limit 2 h)",
    );
    expect(text).not.toContain("Stream access revocations");
    expect(text).toContain(
      "Queue ages: Every queue's oldest item is within limit.",
    );
  });

  it("says which scheduling gauges were not read this run instead of printing them as within limit", async () => {
    schedulingAgesFound.current = {
      unpaidTrialHolds: 0,
      checkoutHolds: 3 * 3600,
    };
    const result = await run();
    const { text } = sentEmail();

    expect(result.headline).toBe("1 new, 1 standing");
    expect(result.unavailableSections).toEqual([]);
    expect(text).toContain(
      "Scheduling ages: Lapsed checkout and pay-link holds: oldest 3 h past due (limit 1 h)",
    );
    expect(text).toContain(
      "Scheduling ages: not read this run: Unanswered reschedule proposals, Unanswered booking requests, Stream access revocations, Ended sessions without an outcome",
    );
    expect(text).not.toContain("Every scheduling sweep's oldest item");
    expect(text).toContain(
      "Queue ages: Every queue's oldest item is within limit.",
    );
  });

  it("starts no scheduling read once the money gauges have used the sample's budget, and still prints the money gauges", async () => {
    const realNow = Date.now.bind(Date);
    let spentMs = 0;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + spentMs);
    // The parked-capture read, the last before the scheduling reads.
    mockDb.payment.findFirst.mockImplementationOnce(async () => {
      spentMs = 10_000;
      return null;
    });
    schedulingAgesFound.current = {
      ...NO_SCHEDULING_AGES,
      checkoutHolds: 3 * 3600,
    };
    try {
      const result = await run();
      const { text } = sentEmail();

      expect(result.unavailableSections).toEqual([]);
      expect(text).toContain(
        "Scheduling ages: not read this run: Unpaid trials still holding time, Unanswered reschedule proposals, Lapsed checkout and pay-link holds, Unanswered booking requests, Stream access revocations, Ended sessions without an outcome",
      );
      expect(text).not.toContain("oldest 3 h past due");
      expect(text).toContain(
        "Queue ages: Every queue's oldest item is within limit.",
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("counts this UTC month's sent bell recipients against the plan's runs, and warns from 80 percent", async () => {
    novuRunsThisMonth = 1_234;
    expect((await run()).headline).toBe("All clear");
    const [query] = mockDb.$queryRaw.mock.calls.find(([q]) =>
      (q as { sql: string }).sql.includes('cardinality("recipients")'),
    ) as [{ sql: string; values: unknown[] }];
    expect(query.sql).toContain('FROM "NotificationOutbox"');
    expect(query.sql).toContain("\"status\" = 'SENT'");
    expect(query.values).toContainEqual(new Date("2026-11-01T00:00:00Z"));
    expect(sentEmail().text).toContain(
      "Novu: 1,234 runs this month (lower-bound estimate from this environment's sent bells) of the plan's 10,000 (12.3%).",
    );

    deliverMock.mockClear();
    novuRunsThisMonth = 8_000;
    expect((await run()).headline).toBe("0 new, 1 standing");
    expect(sentEmail().text).toContain(
      "Novu: 8,000 runs this month (lower-bound estimate from this environment's sent bells) of the plan's 10,000 (80.0%). Runs stop at the allowance",
    );
  });

  it("gives this month's Stream video cost as an estimated range, never as a problem", async () => {
    const joinedAt = new Date("2026-11-01T10:00:00Z");
    mockDb.meetingPresence.findMany.mockResolvedValueOnce([
      {
        joinedAt,
        leftAt: new Date(joinedAt.getTime() + 200 * 60_000),
        meeting: { endedAt: null },
        occurrence: {
          endsAt: joinedAt,
          appointment: {
            appointmentType: "WEBINAR",
            webinar: { webinarPlan: { screenShare: "P1080" } },
          },
        },
      },
    ]);
    mockDb.recording.aggregate.mockResolvedValueOnce({
      _sum: { durationInMinutes: 100 },
    });
    expect((await run()).headline).toBe("All clear");
    expect(mockDb.recording.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          origin: "STREAM",
          recordedAt: { gte: new Date("2026-11-01T00:00:00Z"), lte: now },
        },
      }),
    );
    expect(sentEmail().text).toContain(
      "Stream video: Estimate, not checked against an invoice: $0.90 (cameras only) to $1.80 (a screen shared throughout) this month at Stream's list prices, before its monthly credit; 200 participant-minutes and 100 recorded minutes.",
    );
  });

  it("records an unset heartbeat URL instead of throwing, and never calls Sentry", async () => {
    delete process.env.BETTERSTACK_DIGEST_HEARTBEAT_URL;
    mockDb.emailOutbox.count.mockRejectedValueOnce(new Error("pool timeout"));
    const result = await run();
    expect(result).toMatchObject({
      success: true,
      heartbeat: "not-configured",
      unavailableSections: ["Dead letters"],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    for (const fn of [
      SentryCore.captureException,
      SentryCore.captureMessage,
      SentryNext.captureException,
      SentryNext.captureMessage,
      reportSentryError,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});
