/**
 * @vitest-environment node
 */

/**
 * The daily large-action digest: the previous IST day's money actions of
 * ₹10,000 or more and refunds above ₹5,000, read from the ops log and mailed
 * once per admin and day: every admin's outbox row is staged before any send.
 */
import { beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import fs from "node:fs";
import path from "node:path";

type Row = Record<string, unknown>;
const mockOps: Row[] = vi.hoisted(() => []);
const mockOutbox: Row[] = vi.hoisted(() => []);
let mockAdmins = vi.hoisted(() => ["admin-1"]);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    opsActionLog: {
      findMany: vi.fn(
        async ({
          where,
          take,
        }: {
          where: {
            action: { in: string[] };
            createdAt: { gte: Date; lt: Date };
          };
          take: number;
        }) =>
          mockOps
            .filter(
              (r) =>
                where.action.in.includes(r.action as string) &&
                (r.createdAt as Date) >= where.createdAt.gte &&
                (r.createdAt as Date) < where.createdAt.lt,
            )
            .slice(0, take),
      ),
    },
    user: {
      findMany: vi.fn(async () => mockAdmins.map((id) => ({ id }))),
    },
    emailOutbox: {
      findMany: vi.fn(async ({ where }: { where: Row }) =>
        mockOutbox.filter(
          (r) =>
            r.emailType === where.emailType && r.entityRef === where.entityRef,
        ),
      ),
    },
  },
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, run: () => unknown) => run(),
}));
vi.mock("../../lib/email/preferences", () => ({
  EMAIL_PREFERENCE_SELECT: undefined,
  loadEmailRecipients: async (ids: string[]) =>
    ids.map((userId) => ({
      userId,
      category: null,
      email: `${userId}@example.com`,
      name: "Asha",
      zone: "Asia/Kolkata",
      allowed: true,
      unsubscribeUrl: null,
    })),
}));
vi.mock("../../lib/email/render", () => ({
  renderEmail: async (element: ReactNode) => {
    const { renderToStaticMarkup } =
      await vi.importActual<typeof import("react-dom/server")>(
        "react-dom/server",
      );
    return { html: renderToStaticMarkup(element), text: "" };
  },
}));
type Message = { to: string; deliveryPolicy?: { userId: string } };
/** Staging writes the outbox row, the day's record for that admin. */
const mockStage = vi.hoisted(() =>
  vi.fn(
    async (
      message: Message,
      emailType: string,
      opts: { entityRef: string },
    ) => {
      mockOutbox.push({
        emailType,
        entityRef: opts.entityRef,
        deliveryUserId: message.deliveryPolicy?.userId,
      });
      return { id: `row-${mockOutbox.length}`, idempotencyKey: "k" };
    },
  ),
);
/** The provider call; a test makes one hang to stand for a slow provider. */
const mockAttempt = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      success: true,
      staged: true,
    };
  }),
);
vi.mock("../../lib/email/deliver", () => ({
  stage: (...a: Parameters<typeof mockStage>) => mockStage(...a),
  attempt: (...a: unknown[]) => mockAttempt(...a),
  // The two halves, staged then attempted, as the real deliver() runs them.
  deliver: async (...a: Parameters<typeof mockStage>) =>
    mockAttempt(await mockStage(...a), a[0], a[1]),
}));
/** The run's one report: what it collected, and how often it was sent. */
const mockRunReport = vi.hoisted(() => ({
  add: vi.fn(),
  addFailures: vi.fn(),
  flush: vi.fn(),
}));
const mockCreateRunReport = vi.hoisted(() => vi.fn(() => mockRunReport));
vi.mock("../../lib/email/send-report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/email/send-report")>(
    "../../lib/email/send-report",
  )),
  createRunReport: () => mockCreateRunReport(),
}));
const mockReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => mockReport(...a),
}));

import {
  LARGE_ACTION_DOORS,
  runLargeActionDigest,
} from "../../lib/backoffice/large-action-digest";
import type { ParkedRefundAnswer } from "../../lib/payments/operations/parked-capture-refund";

// 08:30 IST on 16 Dec: the digest covers 15 Dec, 2026-12-14T18:30Z to 2026-12-15T18:30Z.
const NOW = new Date("2026-12-16T03:00:00.000Z");
const YESTERDAY = new Date("2026-12-15T06:00:00.000Z");

function op(action: string, sides: Row, createdAt = YESTERDAY): Row {
  return {
    id: `op-${mockOps.length + 1}`,
    createdAt,
    action,
    actorRole: "ADMIN",
    targetKind: "Payment",
    targetId: `pay-${mockOps.length + 1}`,
    reason: "Customer asked",
    before: null,
    after: null,
    actor: { name: "Asha" },
    ...sides,
  };
}

const refund = (paise: number, at?: Date) =>
  op("refund.issue", { after: { amountRefundedPaise: paise } }, at);

beforeEach(() => {
  vi.clearAllMocks();
  mockOps.length = 0;
  mockOutbox.length = 0;
});

it("lists yesterday's money actions of ₹10,000 or more and refunds above ₹5,000, and nothing else", async () => {
  mockOps.push(
    refund(1_200_000),
    op("support.refund.review", { after: { movedPaise: 600_000 } }),
    op("wallet.adjust", { after: { amountPaise: -1_500_000 } }),
    // Not a refund and under ₹10,000; a refund at the STAFF limit exactly.
    op("payout.approve", { before: { amountPaise: 600_000 } }),
    refund(500_000),
    // Outside the day.
    refund(2_000_000, new Date("2026-12-15T18:30:00.000Z")),
    refund(2_000_000, new Date("2026-12-14T18:29:59.999Z")),
  );

  const run = await runLargeActionDigest(NOW);

  expect(run).toMatchObject({ day: "2026-12-15", actions: 3, sent: 1 });
  expect(mockStage).toHaveBeenCalledTimes(1);
  const [message, emailType, opts] = mockStage.mock.calls[0];
  expect(emailType).toBe("LARGE_ACTION_DIGEST");
  expect(opts.entityRef).toBe("large-action-digest:2026-12-15");
  const sent = message as unknown as {
    to: string;
    subject: string;
    html: string;
  };
  expect(sent.to).toBe("admin-1@example.com");
  expect(sent.subject).toBe("3 large money actions on 2026-12-15");
  for (const amount of ["₹12,000.00", "₹6,000.00", "₹15,000.00"]) {
    expect(sent.html).toContain(amount);
  }
  expect(sent.html).not.toContain("₹20,000");
  expect(sent.html).not.toContain("Consultant payout approved");
  expect(sent.html).toContain("since=2026-12-15&amp;until=2026-12-15");
  expect(mockReport).not.toHaveBeenCalled();
});

// Each door's settled row: the wrapper's status over the intent it recorded and the run's `after`.
const parkedRefundAfter = {
  status: "SUCCEEDED",
  attempt: 1,
  initiatedBy: "op-intent",
  ...({
    gatewayPaymentId: "pay_parked",
    currency: "INR",
    captureStatus: "REFUNDED",
    gatewayRefundId: "rfnd_1",
    refundStatus: "SUCCEEDED",
    amountMinor: 1_200_000,
  } satisfies ParkedRefundAnswer),
};
const eventRefundAfter = {
  status: "SUCCEEDED",
  refundsIssued: 3,
  refundedPaise: 1_500_000,
  alreadyRefunded: false,
  nothingToRefund: false,
};

it.each([
  ["a whole-event refund", "refund.event", eventRefundAfter, "₹15,000.00"],
  [
    "a parked-capture refund",
    "refund.parked-capture",
    parkedRefundAfter,
    "₹12,000.00",
  ],
])(
  "lists a day whose only large action is %s",
  async (_label, action, after, amount) => {
    mockOps.push(op(action, { after }));

    expect(await runLargeActionDigest(NOW)).toMatchObject({
      actions: 1,
      sent: 1,
    });
    expect((mockStage.mock.calls[0][0] as { html?: string }).html).toContain(
      amount,
    );
  },
);

const htmlSent = () =>
  (mockStage.mock.calls[0][0] as unknown as { html: string }).html;

it.each([
  [
    "a wallet refund that is all pending",
    "wallet.refund_remaining",
    {
      startingBalancePaise: 3_000_000,
      balanceAfterPaise: 3_000_000,
      committedPaise: 3_000_000,
      committedPendingPaise: 3_000_000,
    },
    /₹30,000\.00.{1,5}Wallet balance refunded<\/strong>, still pending/,
  ],
  [
    "a wallet refund that is part pending",
    "wallet.refund_remaining",
    {
      startingBalancePaise: 3_000_000,
      balanceAfterPaise: 1_200_000,
      committedPaise: 3_000_000,
      committedPendingPaise: 1_200_000,
    },
    /₹30,000\.00.{1,5}Wallet balance refunded<\/strong>, ₹12,000\.00 of it still pending/,
  ],
  [
    "a wallet refund that settled",
    "wallet.refund_remaining",
    {
      startingBalancePaise: 3_000_000,
      balanceAfterPaise: 0,
      committedPaise: 3_000_000,
      committedPendingPaise: 0,
    },
    /₹30,000\.00.{1,5}Wallet balance refunded<\/strong><br/,
  ],
  [
    "a wallet row from before the committed amount was recorded, by what its balance moved",
    "wallet.refund_remaining",
    {
      startingBalancePaise: 3_000_000,
      balanceAfterPaise: 1_000_000,
      pendingPaise: 1_000_000,
    },
    /₹20,000\.00.{1,5}Wallet balance refunded<\/strong><br/,
  ],
  [
    "a whole class Razorpay accepted as pending",
    "refund.event",
    {
      ...eventRefundAfter,
      committedPaise: 1_500_000,
      committedPendingPaise: 1_500_000,
    },
    /₹15,000\.00.{1,5}Whole class or webinar refunded<\/strong>, still pending/,
  ],
  [
    "a cancelled series whose later seats the refund sweep still sends",
    "class.cancel-series",
    {
      eventRefund: {
        refundedPaise: 1_500_000,
        committedPaise: 4_000_000,
        committedPendingPaise: 2_500_000,
      },
    },
    /₹40,000\.00.{1,5}Class series cancelled<\/strong>, ₹25,000\.00 of it still pending/,
  ],
  [
    "a share left to a person that Razorpay accepted as pending",
    "refund.unrecorded-share",
    { amountRefundedPaise: 1_500_000, rail: "GATEWAY", status: "PENDING" },
    /₹15,000\.00.{1,5}Refund left to a person<\/strong>, still pending/,
  ],
  [
    "a share left to a person that settled",
    "refund.unrecorded-share",
    { amountRefundedPaise: 1_500_000, rail: "GATEWAY", status: "SUCCEEDED" },
    /₹15,000\.00.{1,5}Refund left to a person<\/strong><br/,
  ],
])("says what is still pending: %s", async (_label, action, after, line) => {
  mockOps.push(op(action, { after }));

  expect(await runLargeActionDigest(NOW)).toMatchObject({ actions: 1 });
  expect(htmlSent()).toMatch(line);
});

it.each([
  [
    "wallet.refund_remaining",
    {
      startingBalancePaise: 3_000_000,
      balanceAfterPaise: 0,
      committedPaise: 0,
      committedPendingPaise: 0,
    },
  ],
  ["refund.event", { ...eventRefundAfter, committedPaise: 0 }],
])(
  "leaves out a repeat of %s that only settled what an earlier action committed",
  async (action, after) => {
    mockOps.push(op(action, { after }));
    expect(await runLargeActionDigest(NOW)).toMatchObject({ actions: 0 });
  },
);

it("leaves out a parked-capture refund in another currency", async () => {
  mockOps.push(
    op("refund.parked-capture", {
      after: { ...parkedRefundAfter, currency: "USD" },
    }),
  );
  expect(await runLargeActionDigest(NOW)).toMatchObject({
    actions: 0,
    sent: 0,
  });
});

it("sends nothing on a day with no qualifying action", async () => {
  mockOps.push(refund(400_000), refund(3_000_000, NOW));

  const run = await runLargeActionDigest(NOW);

  expect(run).toMatchObject({ actions: 0, sent: 0 });
  expect(mockStage).not.toHaveBeenCalled();
  expect(mockOutbox).toEqual([]);
});

it("reports a run's stage failure and failed sends in one report, flushed once", async () => {
  mockAdmins = ["admin-1", "admin-2", "admin-3"];
  mockOps.push(refund(1_500_000));
  // One admin's row cannot be staged; the other two sends fail, the stop's first refusal and a terminal one.
  mockStage.mockResolvedValueOnce(null as never);
  const stop = { kind: "quota_daily", message: "quota", stopAlert: true };
  const dead = { kind: "terminal:invalid_api_key", message: "bad key" };
  mockAttempt
    .mockResolvedValueOnce({
      success: false,
      staged: true,
      failure: stop,
    } as never)
    .mockResolvedValueOnce({
      success: false,
      staged: true,
      failure: dead,
    } as never);

  try {
    const run = await runLargeActionDigest(NOW);

    expect(run).toMatchObject({ sent: 0, failed: 1 });
    expect(mockCreateRunReport).toHaveBeenCalledTimes(1);
    expect(mockRunReport.add).toHaveBeenCalledTimes(1);
    expect(mockRunReport.addFailures).toHaveBeenCalledWith(
      "LARGE_ACTION_DIGEST",
      [stop, dead],
    );
    expect(mockRunReport.flush).toHaveBeenCalledTimes(1);
    // A send that crosses a quota line adds that to the same report.
    for (const call of mockAttempt.mock.calls) {
      expect(call[3]).toMatchObject({ report: mockRunReport });
    }
    expect(mockReport).not.toHaveBeenCalled();
  } finally {
    mockAdmins = ["admin-1"];
  }
});

it("does not send twice for one day", async () => {
  mockOps.push(refund(1_500_000));

  expect(await runLargeActionDigest(NOW)).toMatchObject({ sent: 1 });
  expect(await runLargeActionDigest(NOW)).toMatchObject({
    sent: 0,
    alreadySent: 1,
  });
  expect(mockStage).toHaveBeenCalledTimes(1);
  expect(mockOutbox).toHaveLength(1);
});

it("stages every admin's row before the first send, so a slow provider costs only delivery", async () => {
  mockAdmins = ["admin-1", "admin-2"];
  mockOps.push(refund(1_500_000));
  mockAttempt.mockImplementationOnce(() => new Promise(() => undefined));

  void runLargeActionDigest(NOW);
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(mockOutbox.map((row) => row.deliveryUserId)).toEqual([
    "admin-1",
    "admin-2",
  ]);
  mockAdmins = ["admin-1"];
});

it("still mails an incomplete digest when the bounded read was cut and nothing it read qualified", async () => {
  // 1,001 small refunds: the read stops at 1,000, so a large action past them is unseen.
  for (let i = 0; i < 1_001; i += 1) mockOps.push(refund(100_000));

  const run = await runLargeActionDigest(NOW);

  expect(run).toMatchObject({ actions: 0, sent: 1 });
  const sent = mockStage.mock.calls[0][0] as unknown as {
    subject: string;
    html: string;
  };
  expect(sent.subject).toBe(
    "Large money actions on 2026-12-15: list incomplete",
  );
  expect(sent.html).toContain("the audit log has the rest");
});

it("reads only actions some ops door writes", () => {
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(full);
      // The digest's own table names every slug; it is not a door.
      return entry.name.endsWith(".ts") &&
        entry.name !== "large-action-digest.ts"
        ? [fs.readFileSync(full, "utf8")]
        : [];
    });
  const code = ["app/api", "lib"]
    .flatMap((dir) => sources(path.join(__dirname, "../..", dir)))
    .join("\n");
  // Two doors name their action from the body: `payout.${action}` and `orgPayout.resolve-${outcome}`.
  const written = (slug: string) =>
    code.includes(`"${slug}"`) ||
    /^payout\.resolve-(not-)?paid$/.test(slug) ||
    /^orgPayout\.resolve-(not-)?paid$/.test(slug) ||
    slug === "payout.approve";
  expect(LARGE_ACTION_DOORS.filter((slug) => !written(slug))).toEqual([]);
});
