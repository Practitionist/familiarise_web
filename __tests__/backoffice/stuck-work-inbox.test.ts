/** @vitest-environment node */

/**
 * What Stuck reads: each watched queue oldest first and one page at a time,
 * with an action only on a row its route would take.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const HOUR = vi.hoisted(() => 60 * 60 * 1000);
const mockNow = vi.hoisted(() => new Date("2026-11-01T10:00:00Z"));

type Args = {
  orderBy: Array<Record<string, "asc" | "desc">>;
  take: number;
  skip?: number;
};
const mockRows = vi.hoisted(
  () => (rows: Array<Record<string, unknown>>, field: string) =>
    vi.fn(async ({ orderBy, take, skip = 0 }: Args) => {
      const at = (r: Record<string, unknown>) => (r[field] as Date).getTime();
      const asc = [...rows].sort((a, b) => at(a) - at(b));
      return (orderBy[0][field] === "asc" ? asc : asc.reverse()).slice(
        skip,
        skip + take,
      );
    }),
);
/** The second oldest carries a credential, which is never sent again; the third has a two-word type. */
const mockEmailType = vi.hoisted(() => (i: number) => {
  if (i === 1) return "PASSWORD_RESET";
  return i === 2 ? "APPOINTMENT_RESCHEDULED" : "BOOKING";
});
const mockEmails = vi.hoisted(() =>
  Array.from({ length: 60 }, (_, i) => ({
    id: `e${String(i).padStart(2, "0")}`,
    recipient: "learner@example.com",
    emailType: mockEmailType(i),
    status: "DEAD_LETTER",
    attempts: 5,
    lastError: "bounced",
    nextRetryAt: null,
    resendId: null,
    sentAt: null,
    firstAttemptAt: null,
    createdAt: new Date(mockNow.getTime() - (100 - i) * HOUR),
    updatedAt: new Date(mockNow.getTime() - (100 - i) * HOUR),
  })),
);
const mockDisputes = vi.hoisted(() => [
  {
    id: "d-late",
    paymentId: "p1",
    status: "NEEDS_RESPONSE",
    dueAt: new Date(mockNow.getTime() - 42 * 24 * HOUR),
  },
  {
    id: "d-soon",
    paymentId: "p2",
    status: "NEEDS_RESPONSE",
    dueAt: new Date(mockNow.getTime() + 5 * HOUR),
  },
]);
const mockWebhooks = vi.hoisted(() => [
  {
    id: "wh-gave-up",
    eventType: "payment.captured",
    receivedAt: new Date(mockNow.getTime() - 9 * 24 * HOUR),
    deferCount: 12,
    error: "gave up: handler kept timing out",
  },
  {
    id: "wh-retrying",
    eventType: "refund.processed",
    receivedAt: new Date(mockNow.getTime() - 3 * HOUR),
    deferCount: 2,
    error: "timeout",
  },
]);
const mockParked = vi.hoisted(() => [
  {
    gatewayPaymentId: "pay_Parked0000001",
    gatewayOrderId: "order_Parked0001",
    paymentId: null,
    reason: "NO_MATCHING_ORDER",
    currency: "INR",
    amountMinor: 50_000,
    refundedMinor: 0,
    status: "OPEN",
    claimAmountMinor: null,
    claimedAt: null,
    createdAt: new Date(mockNow.getTime() - 2 * HOUR),
    refunds: [],
  },
]);
const mockEmpty = vi.hoisted(() => () => ({
  findMany: vi.fn(async () => []),
  count: vi.fn(async () => 0),
}));
/** A captured top-up the wallet never received. */
const mockTopUp = {
  id: "topup-1",
  clientIdempotencyKey: "we_5f3a",
  gatewayOrderId: "order_TopUp000001",
  gatewayPaymentId: "pay_TopUp00000001",
  amountPaise: 500_000,
  status: "PENDING",
  capturedAt: new Date(mockNow.getTime() - 3 * HOUR),
  createdAt: new Date(mockNow.getTime() - 4 * HOUR),
  billingAccount: {
    ownerOrgId: "org-1",
    organization: { name: "Acme Learning" },
  },
};
const mockFull = vi.hoisted(
  () =>
    (topUps: Array<Record<string, unknown>> = []) => ({
      payment: mockEmpty(),
      expertPayout: mockEmpty(),
      organizationPayout: mockEmpty(),
      organizationInvoice: mockEmpty(),
      refund: mockEmpty(),
      dispute: {
        findMany: mockRows(mockDisputes, "dueAt"),
        count: vi.fn(async () => 2),
      },
      webhookEvent: {
        findMany: mockRows(mockWebhooks, "receivedAt"),
        count: vi.fn(async () => 2),
      },
      emailOutbox: {
        findMany: mockRows(mockEmails, "updatedAt"),
        count: vi.fn(async () => 60),
      },
      notificationOutbox: mockEmpty(),
      parkedCapture: {
        findMany: mockRows(mockParked, "createdAt"),
        count: vi.fn(async () => 1),
      },
      walletTopUp: {
        findMany: mockRows(topUps, "capturedAt"),
        count: vi.fn(async () => topUps.length),
      },
    }),
);
let mockDb = vi.hoisted(() => mockFull());
// The refunded-live-bookings selection, empty here.
const mockQueryRaw = vi.hoisted(() => vi.fn(async () => []));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return { ...mockDb, $queryRaw: mockQueryRaw };
  },
}));

import {
  BACKLOG_PAGE_SIZE,
  isAttentionQueueKey,
  readNeedsAttention,
} from "@/lib/backoffice/needs-attention";
import { uncreditedTopUpWhere } from "@/lib/backoffice/queue-predicates";
import { systemBacklogSchema } from "@/schemas/backoffice/system-backlog";
import { EMAIL_REPLAY_EXPLANATIONS } from "@/lib/email/replay-policy";

/** What `GET /api/admin/system-jobs/backlog` answers for a URL, from the reader itself. */
async function backlogBody(url: string) {
  const params = new URL(url, "http://localhost").searchParams;
  const queue = params.get("queue") ?? "";
  const pages = isAttentionQueueKey(queue)
    ? { [queue]: Number(params.get("page") ?? "1") }
    : {};
  return {
    queues: await readNeedsAttention(mockNow, pages),
    pageSize: BACKLOG_PAGE_SIZE,
  };
}

const statements = () =>
  Object.values(mockDb).reduce(
    (n, m) => n + m.findMany.mock.calls.length + m.count.mock.calls.length,
    mockQueryRaw.mock.calls.length,
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockDb = mockFull();
});

describe("the reader", () => {
  it("reads each queue oldest first, one page at a time, with one statement for a queue that fits its first page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const queues = await readNeedsAttention(mockNow);
    expect(warn).not.toHaveBeenCalled();
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails).toMatchObject({ total: 60, page: 1 });
    expect(emails?.rows.map((e) => e.id)).toEqual(
      mockEmails.slice(0, 25).map((e) => e.id),
    );
    // Fifteen reads, one for each table or selection, and one count for the queue that overflows its page.
    expect(statements()).toBe(16);
    // Two queues under one page are their own totals.
    expect(queues.find((q) => q.key === "disputesDue")?.items?.total).toBe(2);
  });

  it("reads the named page of the named queue and leaves the others on their first", async () => {
    const queues = await readNeedsAttention(mockNow, { emailRetries: 3 });
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails).toMatchObject({ total: 60, page: 3 });
    expect(emails?.rows.map((e) => e.id)).toEqual(
      mockEmails.slice(50).map((e) => e.id),
    );
    expect(queues.find((q) => q.key === "disputesDue")?.items?.page).toBe(1);
  });

  it("reads a page past the end of a queue as its last page", async () => {
    const queues = await readNeedsAttention(mockNow, { emailRetries: 9 });
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails).toMatchObject({ total: 60, page: 3 });
    expect(emails?.rows).toHaveLength(10);
  });

  it("offers a requeue only for an event the retries gave up on, and a retry only for an email its route would take", async () => {
    const queues = await readNeedsAttention(mockNow);
    const webhooks = queues.find((q) => q.key === "webhookEvents")?.items;
    expect(webhooks?.rows.map((w) => [w.id, w.action])).toEqual([
      ["wh-gave-up", { kind: "webhookRequeue", webhookEventId: "wh-gave-up" }],
      ["wh-retrying", undefined],
    ]);
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails?.rows[0].action).toEqual({
      kind: "emailRetry",
      emailId: "e00",
    });
    expect(emails?.rows[0].state).toBe(
      "Booking email to learner@example.com, gave up",
    );
  });

  it("names a failed email's type in words, never as the stored value", async () => {
    const queues = await readNeedsAttention(mockNow);
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails?.rows[2].state).toBe(
      "Appointment rescheduled email to learner@example.com, gave up",
    );
    expect(JSON.stringify(emails?.rows)).not.toMatch(
      /APPOINTMENT_RESCHEDULED|DEAD_LETTER/,
    );
  });

  it("says why an email that gave up cannot be sent again, offers it no action and links nowhere on Compliance", async () => {
    const queues = await readNeedsAttention(mockNow);
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    const credential = emails?.rows[1];
    expect(credential?.action).toBeUndefined();
    expect(credential?.note).toBe(EMAIL_REPLAY_EXPLANATIONS.credential);
    // An email the route would take needs no explanation.
    expect(emails?.rows[0].note).toBeUndefined();
    for (const row of emails?.rows ?? []) {
      expect(row.links).toEqual([
        { label: "All jobs", path: "system-jobs?tab=jobs" },
      ]);
    }
  });

  it("lists a captured top-up the wallet never received, by the shared predicate, with its organisation, amount and order", async () => {
    const db = mockFull([mockTopUp]);
    mockDb = db;
    const queues = await readNeedsAttention(mockNow);
    const queue = queues.find((q) => q.key === "uncreditedTopUps");
    expect(queue).toMatchObject({
      label: "Wallet money that didn’t arrive",
      deadline: false,
    });
    expect(queue?.runbookUrl).toMatch(
      /#2-a-wallet-top-up-was-paid-but-not-credited$/,
    );
    expect(queue?.items).toEqual({
      total: 1,
      page: 1,
      rows: [
        {
          id: "pay_TopUp00000001",
          state: "Acme Learning: ₹5,000.00 authorised, pending",
          ageMs: 3 * HOUR,
          attempts: null,
          lastError: "Top-up we_5f3a, order order_TopUp000001",
          links: [{ label: "Organisation", path: "organizations/org-1" }],
        },
      ],
    });
    expect(db.walletTopUp.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: uncreditedTopUpWhere(mockNow),
        orderBy: [{ capturedAt: "asc" }, { id: "asc" }],
      }),
    );
  });

  it("says a payout waiting for a person is waiting for one, not only that it is processing", async () => {
    const payout = (id: string, needsReconciliationAt: Date | null) => ({
      id,
      status: "PROCESSING",
      updatedAt: new Date(mockNow.getTime() - 30 * HOUR),
      retryCount: 3,
      failureReason: null,
      needsReconciliationAt,
    });
    mockDb = {
      ...mockFull(),
      expertPayout: {
        findMany: mockRows(
          [payout("xp-parked", mockNow), payout("xp-sending", null)],
          "updatedAt",
        ),
        count: vi.fn(async () => 2),
      },
    } as unknown as typeof mockDb;

    const queues = await readNeedsAttention(mockNow);

    const rows = queues.find((q) => q.key === "payoutsStuck")?.items?.rows;
    expect(rows?.map((r) => [r.id, r.state])).toEqual([
      [
        "xp-parked",
        "Expert payout, no clear answer from RazorpayX, waiting for a person",
      ],
      ["xp-sending", "Expert payout, processing"],
    ]);
  });

  it("says what to do for every queue in one phrase, with no internal vocabulary", async () => {
    const queues = await readNeedsAttention(mockNow);
    expect(queues).toHaveLength(14);
    for (const queue of queues) {
      expect(queue.todo.length).toBeGreaterThan(0);
      expect(queue.todo.length).toBeLessThan(90);
      expect(`${queue.label} ${queue.todo}`).not.toMatch(
        /sweep|door|ladder|healer|bucket|outbox|lease|dead.?letter|novu|stream|cron/i,
      );
    }
  });

  it("keeps every field the reader answers", async () => {
    mockDb = {
      ...mockFull(),
      parkedCapture: {
        findMany: mockRows(
          [{ ...mockParked[0], amountMinor: 1_500_000 }],
          "createdAt",
        ),
        count: vi.fn(async () => 1),
      },
    };
    const body = JSON.parse(
      JSON.stringify(await backlogBody("/api/admin/system-jobs/backlog")),
    );
    expect(systemBacklogSchema.parse(body)).toEqual(body);
  });
});
