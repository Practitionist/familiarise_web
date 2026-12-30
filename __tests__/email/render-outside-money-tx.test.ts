/**
 * @vitest-environment node
 */

// A broken template never aborts the money or moderation write it rides on:
// converted producers render before their transaction opens, and a render
// failure stages nothing (or a `review:render_failed` row) instead of throwing.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockEvents: string[] = vi.hoisted(() => []);
const mockRender = vi.hoisted(() => vi.fn());
const mockCreatedEmails: { data: Record<string, unknown> }[] = vi.hoisted(
  () => [],
);
const mockDb = await vi.hoisted(async () => ({
  user: { findMany: vi.fn() },
  emailOutbox: {
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      mockCreatedEmails.push(args);
      return { id: `fe_${mockCreatedEmails.length}` };
    }),
  },
  emailSuppression: { findUnique: vi.fn(async () => null) },
  organizationInvoice: { findMany: vi.fn(), updateMany: vi.fn() },
  // The bank took no payment back.
  dispute: { count: vi.fn(async () => 0) },
  ledgerTransaction: { count: vi.fn(async () => 0) },
  orgAuditLog: {
    create: vi.fn(async function () {
      return {};
    }),
  },
  expertReview: { findUnique: vi.fn(), updateMany: vi.fn() },
  expertPayout: { updateMany: vi.fn(), findUnique: vi.fn() },
  expertEarnings: {
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  notificationOutbox: { upsert: vi.fn() },
  organizationPayout: { updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  organizationEarnings: {
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  tDSRecord: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  orgMembership: { findMany: vi.fn(async () => [{ userId: "owner-1" }]) },
  $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
    mockEvents.push("begin");
    const result = await run(mockDb);
    mockEvents.push("commit");
    return result;
  }),
}));

vi.mock("@/lib/prisma", () => ({
  ALLOCATION_TX_TIMEOUT_MS: undefined,
  ALLOCATION_TX_MAX_WAIT_MS: undefined,
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
// No case here ends a collaboration; the Stream graph behind it stays unloaded.
vi.mock("@/lib/stream/access-revocation", () => ({}));
vi.mock("@/lib/email/render", () => ({
  renderEmail: (...args: unknown[]) => {
    mockEvents.push("render");
    return mockRender(...args);
  },
}));
vi.mock("@/lib/email/deliver", async () => ({
  ...(await vi.importActual<typeof import("@/lib/email/deliver")>(
    "@/lib/email/deliver",
  )),
  attempt: vi.fn(),
  deliver: vi.fn(async function () {
    return { success: true, staged: true };
  }),
}));
vi.mock("@/emails/payments/PayoutStatusEmail", () => ({
  PayoutStatusEmail: () => {
    throw new Error("payout template boom");
  },
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@/lib/payments/payouts/clawback-recovery", () => ({
  CLAWBACK_VOID_KEY_PREFIX: "clawback-void:",
  DISPUTE_FEE_KEY_FAMILY: "dispute-fee",
  DISPUTE_FEE_SENT_KEY_PREFIX: "dispute-fee-sent:",
  ORG_CLAWBACK_KEY_PREFIX: "clawback:",
  releaseClawbackRecovery: vi.fn(),
}));
vi.mock("@/lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(),
}));
vi.mock("@/lib/novu/service", () => ({
  notifyPayoutFailed: vi.fn(async () => null),
  notifyPayoutProcessed: vi.fn(async () => null),
}));
vi.mock("@/lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("@/lib/db/serializable-retry", () => ({
  withSerializableRetry: (run: () => unknown) => run(),
}));
vi.mock("@/lib/feature-flags", () => ({ ENABLE_DUNNING_SUSPEND: false }));
vi.mock("@/lib/payments/core/razorpay", () => ({
  readRazorpayOrderHolding: vi.fn(),
}));
vi.mock("@/lib/payments/billing/invoice-balance", () => ({
  invoiceOutstandingPaise: vi.fn(),
}));
vi.mock("@/lib/payments/billing/org-invoice-settlement", () => ({
  applyOrgInvoiceCapture: vi.fn(),
}));
vi.mock("@/lib/novu/org-workflows", () => ({
  notifyOrgInvoiceOverdue: vi.fn(async () => []),
  notifyOrgPayoutFailed: vi.fn(async () => []),
  rosterForOrg: vi.fn(async () => ["owner-1"]),
  VISIBILITY_ROLES: ["OWNER"],
}));
vi.mock("@/lib/novu/outbox", () => ({ attemptTrigger: vi.fn() }));
vi.mock("@/lib/novu/stage-bell", () => ({
  stageBell: vi.fn(async () => null),
}));
vi.mock("@/lib/novu", () => ({ attemptTrigger: vi.fn() }));
vi.mock("@/lib/reviews", () => ({ recomputeExpertRating: vi.fn() }));
vi.mock("@/lib/stream-client", () => ({}));

import * as Sentry from "@sentry/nextjs";
import { runDunning } from "@/jobs/billing/dunning";
import {
  prepareRefundProcessedEmail,
  stageRefundProcessedEmail,
} from "@/lib/email/senders/money";
import { markOrgPayoutFailed } from "@/lib/payments/payouts/org-payout-service";
import { rejectPayout } from "@/lib/payments/payouts/payout-service";
import {
  applyTransactionalEffects,
  prepareModerationNotices,
} from "@/lib/moderation/side-effects";
import { stagePaymentSuccessEmail } from "@/lib/payments/webhooks/staged-emails";

function user(id: string) {
  return {
    id,
    email: `${id}@example.com`,
    name: id,
    timezone: "Asia/Kolkata",
    notificationPreferences: null,
  };
}

const boom = () => Promise.reject(new Error("template boom"));

beforeEach(() => {
  vi.clearAllMocks();
  mockEvents.length = 0;
  mockCreatedEmails.length = 0;
  process.env.EMAIL_DELIVERY_MODE = "live";
  mockDb.user.findMany.mockResolvedValue([user("owner-1")]);
  mockRender.mockImplementation(boom);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const traceRows = () =>
  mockCreatedEmails
    .map((row) => row.data)
    .filter((data) => data.lastError === "review:render_failed");

it("dunning: the claim commits, the render ran before it opened, and the miss leaves a trace row", async () => {
  mockDb.organizationInvoice.findMany
    .mockResolvedValueOnce([
      {
        id: "inv-1",
        organizationId: "org-1",
        invoiceNumber: "INV-1",
        totalPaise: 100_000,
        displayCurrency: "INR",
        dueDate: new Date("2026-09-01T00:00:00Z"),
        organization: { name: "Org" },
      },
    ])
    .mockResolvedValueOnce([]);
  mockDb.organizationInvoice.updateMany.mockResolvedValue({ count: 1 });

  const stats = await runDunning({ limit: 5 });

  expect(stats).toMatchObject({ markedOverdue: 1, failed: 0 });
  expect(mockDb.organizationInvoice.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ status: "OVERDUE" }),
    }),
  );
  expect(mockEvents).toEqual(["render", "begin", "commit"]);
  expect(traceRows()).toEqual([
    expect.objectContaining({
      emailType: "ORG_INVOICE_OVERDUE",
      recipient: "owner-1@example.com",
      status: "DEAD_LETTER",
      htmlBody: "",
      entityRef: "orgInvoice:inv-1",
    }),
  ]);
  expect(Sentry.captureException).not.toHaveBeenCalled();
});

it("refund receipt: staging a pre-rendered failure never renders in the transaction, never throws, and leaves a trace row", async () => {
  const args = {
    userId: "owner-1",
    paymentId: "pay-1",
    amountPaise: 50_000,
    currency: "INR",
  };
  const pre = await prepareRefundProcessedEmail(args);
  mockEvents.length = 0;

  await expect(
    mockDb.$transaction(() =>
      stageRefundProcessedEmail(mockDb as never, args, pre),
    ),
  ).resolves.toEqual([]);

  expect(mockEvents).toEqual(["begin", "commit"]);
  expect(traceRows()).toEqual([
    expect.objectContaining({
      emailType: "REFUND_PROCESSED",
      entityRef: "payment:pay-1",
    }),
  ]);
});

it("payment-success receipt: a render that failed before the capture stages its trace inside it", async () => {
  const payment = { id: "pay-2", user: { email: "buyer@example.com" } };

  await expect(
    stagePaymentSuccessEmail(
      mockDb as never,
      payment as never,
      {} as never,
      "CONSULTATION",
      null,
    ),
  ).resolves.toBeNull();

  expect(traceRows()).toEqual([
    expect.objectContaining({
      emailType: "PAYMENT_SUCCESS",
      recipient: "buyer@example.com",
      entityRef: "payment:pay-2",
    }),
  ]);
});

it("payout batch: a broken payout template commits every payout with one trace row each and no Sentry event", async () => {
  mockRender.mockResolvedValue({ html: "<p>ok</p>", text: "ok" });
  mockDb.expertPayout.updateMany.mockResolvedValue({ count: 1 });
  mockDb.expertPayout.findUnique.mockImplementation(async function () {
    return {
      amount: 10_000,
      currency: "INR",
      method: "BANK_TRANSFER",
      expertProfile: { userId: "owner-1" },
    };
  });
  mockDb.organizationPayout.updateMany.mockResolvedValue({ count: 1 });
  mockDb.organizationPayout.findUniqueOrThrow.mockImplementation(
    async function (args: { where: { id: string } }) {
      return {
        id: args.where.id,
        organizationId: "org-1",
        netPayoutPaise: 20_000,
        currency: "INR",
        organization: { name: "Org" },
      };
    },
  );

  for (const id of ["po-1", "po-2", "po-3"]) {
    await rejectPayout(id, "bank rejected");
  }
  for (const id of ["opo-1", "opo-2"]) {
    await expect(markOrgPayoutFailed(id, "bank rejected")).resolves.toEqual({
      wasNoOp: false,
      status: "FAILED",
    });
  }

  expect(mockDb.expertPayout.updateMany).toHaveBeenCalledTimes(3);
  expect(mockDb.organizationPayout.updateMany).toHaveBeenCalledTimes(2);
  expect(traceRows().map((row) => row.entityRef)).toEqual([
    "payout:po-1",
    "payout:po-2",
    "payout:po-3",
    "orgPayout:opo-1",
    "orgPayout:opo-2",
  ]);
  expect(Sentry.captureException).not.toHaveBeenCalled();
  expect(Sentry.captureMessage).not.toHaveBeenCalled();
});

it("moderation: the takedown commits with a broken template, rendered before the decision's transaction", async () => {
  mockDb.expertReview.findUnique.mockResolvedValue({
    expertProfileId: "cp-1",
    deletedAt: null,
    removedBy: null,
  });
  mockDb.expertReview.updateMany.mockResolvedValue({ count: 1 });
  const input = {
    actionType: "CONTENT_REMOVED" as const,
    report: {
      id: "rep-1",
      type: "REVIEW" as const,
      reportedById: "owner-1",
      targetUserId: "owner-1",
      reviewId: "rev-1",
    },
    staffUserId: "staff-1",
  };

  const drafts = await prepareModerationNotices(input);
  const result = await mockDb.$transaction((tx) =>
    applyTransactionalEffects(tx as never, input, drafts),
  );

  expect(result).toMatchObject({ reviewRemoved: true });
  expect(mockDb.expertReview.updateMany).toHaveBeenCalledTimes(1);
  expect(mockEvents).toEqual(["render", "render", "begin", "commit"]);
  expect(mockDb.emailOutbox.create).not.toHaveBeenCalled();
});
