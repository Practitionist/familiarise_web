/**
 * @vitest-environment node
 */

/**
 * The relay and the campaign step share one job run: a relay that fills its
 * time must leave room for campaign sends, and settlement runs on every tick.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailBatchOutbox, EmailOutbox } from "@prisma/client";

const mockDb = await vi.hoisted(async () => {
  const { EmailOutbox } = await import("@prisma/client");
  const { EmailBatchOutbox } = await import("@prisma/client");
  return {
    due: [] as EmailOutbox[],
    batches: [] as EmailBatchOutbox[],
    campaigns: new Map<string, "SENDING" | "FINISHED">(),
    recipients: new Map<string, { campaignId: string; status: string }>(),
  };
});
/** How long one relay provider call takes, on the fake clock. */
let mockRelaySendMs = vi.hoisted(() => 1_000);
const mockRelaySend = vi.hoisted(() =>
  vi.fn(
    () =>
      new Promise((resolve) =>
        setTimeout(
          () => resolve({ data: { id: "re_1" }, error: null }),
          mockRelaySendMs,
        ),
      ),
  ),
);
const mockBatchSend = vi.hoisted(() =>
  vi.fn(async function () {
    return { data: {}, error: null };
  }),
);
const mockCampaignAttempt = vi.hoisted(() =>
  vi.fn(
    (_staged: { id: string }) =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ success: true }), 200),
      ),
  ),
);
let mockLease = vi.hoisted(() => new AbortController());

vi.mock("resend", () => ({
  Resend: vi.fn(function () {
    return {
      emails: { send: mockRelaySend },
      batch: { send: mockBatchSend },
    };
  }),
}));
vi.mock("@/lib/cron/with-cron-lock", () => ({
  withCronLock: (
    _job: string,
    _opts: unknown,
    run: (ctx: { signal: AbortSignal }) => unknown,
  ) => run({ signal: mockLease.signal }),
}));
vi.mock("@/lib/observability/ops-chat", () => ({ postOpsChat: vi.fn() }));
vi.mock("@/lib/notifications/reminder-due", () => ({
  REMINDER_SUPERSEDED: "superseded",
  reminderSuperseded: async () => false,
}));
vi.mock("@/lib/email/delivery-policy", () => ({
  deliveryPolicyOf: () => null,
  emailPolicyRefusal: async () => null,
}));
vi.mock("@/lib/email/suppression", () => ({
  normaliseEmail: (email: string) => email,
  findSuppressed: async () => new Map(),
}));
vi.mock("@/lib/newsletter/service", () => ({
  withLiveMarketingConsent: async (rows: unknown[]) => rows,
}));
vi.mock("@/lib/email/deliver", () => ({
  getResendClient: () => ({}),
  stage: async (_m: unknown, _t: string, opts: { id: string }) => ({
    id: opts.id,
  }),
  attempt: (staged: { id: string }) => mockCampaignAttempt(staged),
}));
vi.mock("@/lib/prisma", async () => {
  const { fakeStopStore } = await vi.importActual<
    typeof import("../fixtures/sending-stop-store.vt")
  >("../fixtures/sending-stop-store.vt");
  const stop = fakeStopStore();
  const openRows = (where: {
    campaignId: string;
    status: string | { in: string[] };
  }) => {
    const wanted =
      typeof where.status === "string" ? [where.status] : where.status.in;
    return [...mockDb.recipients].filter(
      ([, r]) => r.campaignId === where.campaignId && wanted.includes(r.status),
    );
  };
  const db = {
    emailOutbox: {
      // The due read; the read of rows settled without a send (it names a status) finds none.
      findMany: async ({ where, take }: { where: object; take: number }) =>
        "status" in where ? [] : mockDb.due.slice(0, take),
      findFirst: async () => mockDb.due[0] ?? null,
      updateMany: async (args: {
        where: { id: string; status?: unknown };
        data: { status?: string };
      }) => {
        if (args.data.status === "SENT") {
          mockDb.due = mockDb.due.filter((r) => r.id !== args.where.id);
        }
        return { count: 1 };
      },
    },
    emailSuppression: { findUnique: async () => null },
    emailBatchOutbox: {
      findMany: async ({ where }: { where: object }) =>
        "status" in where ? [] : mockDb.batches,
      updateMany: async (args: { data: { status?: string } }) => {
        if (args.data.status === "SENT") mockDb.batches = [];
        return { count: 1 };
      },
    },
    campaign: {
      findMany: async () =>
        [...mockDb.campaigns]
          .filter(([, status]) => status === "SENDING")
          .map(([id]) => ({ id, subject: "s", htmlBody: "h", textBody: "t" })),
      updateMany: async (args: {
        where: { id: string };
        data: { status?: "FINISHED" };
      }) => {
        if (args.data.status) {
          mockDb.campaigns.set(args.where.id, args.data.status);
        }
        return { count: 1 };
      },
    },
    campaignRecipient: {
      findMany: async (args: {
        where: { campaignId: string; status: string };
        take: number;
      }) =>
        openRows(args.where)
          .slice(0, args.take)
          .map(([id]) => ({
            id,
            email: `${id}@example.com`,
            member: { status: "SUBSCRIBED" },
          })),
      findUnique: async () => ({ member: { status: "SUBSCRIBED" } }),
      count: async (args: {
        where: { campaignId: string; status: { in: string[] } };
      }) => openRows(args.where).length,
      updateMany: async (args: {
        where: { id: string };
        data: { status: string };
      }) => {
        mockDb.recipients.get(args.where.id)!.status = args.data.status;
        return { count: 1 };
      },
    },
    emailSendingStop: stop.emailSendingStop,
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) =>
      sql.join("?").includes("NewsletterMailingListMember")
        ? [{ status: "SUBSCRIBED" }]
        : stop.$queryRaw(sql, ...values),
    /** The outcome copy: every staged recipient of the campaign has been sent. */
    $executeRaw: async (_sql: unknown, ...values: unknown[]) => {
      for (const row of mockDb.recipients.values()) {
        if (row.campaignId === values.at(-1) && row.status === "STAGED") {
          row.status = "SENT";
        }
      }
      return 0;
    },
    $transaction: async (run: (tx: unknown) => unknown) => run(db),
  };
  return { __esModule: true, default: db };
});

import { retryFailedEmails } from "@/jobs/email/retry-failed-emails";

const OLD_KEY = process.env.RESEND_API_KEY;

function dueRow(id: string): EmailOutbox {
  return {
    id,
    recipient: "user@example.com",
    fromAddress: "Familiarise <payments@mail.test>",
    replyTo: null,
    headers: null,
    tags: null,
    subject: "Payment Confirmed",
    htmlBody: "<p>Thanks</p>",
    textBody: null,
    emailType: "PAYMENT_SUCCESS",
    status: "PENDING",
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    sentAt: null,
    resendId: null,
    entityRef: null,
    deliveryUserId: null,
    deliveryCategory: null,
    firstAttemptAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function recipient(campaignId: string, id: string, status: string) {
  mockDb.recipients.set(id, { campaignId, status });
}

const statuses = (campaignId: string, status: string) =>
  [...mockDb.recipients.values()].filter(
    (r) => r.campaignId === campaignId && r.status === status,
  ).length;

async function tick() {
  const run = retryFailedEmails({ limit: 20 });
  await vi.advanceTimersByTimeAsync(60_000);
  return run;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  process.env.RESEND_API_KEY = "re_fake";
  mockRelaySendMs = 1_000;
  mockLease = new AbortController();
  mockDb.due = Array.from({ length: 40 }, (_, i) => dueRow(`row-${i}`));
  mockDb.batches = [];
  mockDb.recipients.clear();
  // The queued campaign is the older one, so its sends come before the other's settlement.
  mockDb.campaigns = new Map([
    ["queued", "SENDING"],
    ["done", "SENDING"],
  ]);
  for (let i = 0; i < 200; i += 1) recipient("queued", `q-${i}`, "QUEUED");
  recipient("done", "d-1", "STAGED");
});

afterEach(() => {
  vi.useRealTimers();
  if (OLD_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = OLD_KEY;
});

describe("a relay that uses its whole time", () => {
  it("leaves each tick room for queued campaign mail and closes a finished campaign", async () => {
    for (let n = 1; n <= 3; n += 1) {
      const before = mockCampaignAttempt.mock.calls.length;
      const result = await tick();

      // 8 s of 1 s calls with 125 ms gaps: the relay starts 8 sends and no more.
      expect(result.sent).toBe(8);
      expect(mockDb.due).toHaveLength(40 - 8 * n);
      expect(mockCampaignAttempt.mock.calls.length).toBeGreaterThan(before);
      expect(mockDb.campaigns.get("done")).toBe("FINISHED");
      expect(statuses("done", "SENT")).toBe(1);
    }
    // Bounded: the campaign has only what is left of the 12 s it may start sends in.
    expect(mockCampaignAttempt.mock.calls.length).toBeLessThan(60);
  });

  it("still copies results and finishes when one call outlasts the campaign window", async () => {
    mockRelaySendMs = 13_000;

    const result = await tick();

    expect(result.sent).toBe(1);
    expect(mockCampaignAttempt).not.toHaveBeenCalled();
    expect(mockDb.campaigns.get("done")).toBe("FINISHED");
  });

  it("leaves a batch due and sends it on a quiet tick", async () => {
    mockDb.batches = [
      {
        id: "batch-1",
        idempotencyKey: "k",
        emailType: "NEWSLETTER_BROADCAST",
        payload: [{ from: "a@x.in", to: "b@y.in", subject: "s", html: "h" }],
        status: "PENDING",
        attempts: 0,
        nextRetryAt: null,
        lastError: null,
        sentAt: null,
        firstAttemptAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    await tick();
    expect(mockBatchSend).not.toHaveBeenCalled();
    expect(mockDb.batches).toHaveLength(1);

    mockDb.due = [];
    await tick();
    expect(mockBatchSend).toHaveBeenCalledTimes(1);
  });

  it("stops the relay and the campaign step when the lease aborts", async () => {
    setTimeout(() => mockLease.abort(), 2_000);

    const result = await tick();

    expect(result.sent).toBe(2);
    expect(mockCampaignAttempt).not.toHaveBeenCalled();
    expect(mockDb.campaigns.get("done")).toBe("SENDING");
  });
});
