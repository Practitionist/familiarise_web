/**
 * @jest-environment node
 */

/**
 * PM-4 / PM-13 — dispute-create + refund-failed webhook correctness in
 * app/api/webhooks/utils.ts.
 *
 * PM-4: handleDisputeCreated must page (recordSystemError, CRITICAL_DISPUTE_
 *   UNLINKED) when it can't link the dispute to a payment — both when the
 *   Razorpay lookup throws AND when no payment row matches. Otherwise a dropped
 *   dispute leaves disputed earnings payable until the 6h reconcile cron.
 * PM-13: handleRefundCreated must NOT mint an orphan FAILED Refund row for a
 *   `refund.failed` event on an existing B2C payment when we have no prior
 *   Refund row (dashboard-initiated refund). No money moves either way.
 *
 * We drive the handlers against an in-memory prisma tx stub and mock the
 * razorpay client + system-events recorder so we assert side effects directly.
 */

const recordSystemError = jest.fn().mockResolvedValue(undefined);
const razorpayPaymentsFetch = jest.fn();

jest.mock("../../lib/enterprise/system-events", () => {
  const recordSystemEvent = jest.fn().mockResolvedValue(undefined);
  return {
    __esModule: true,
    recordSystemError: (...args: unknown[]) => recordSystemError(...args),
    recordSystemEvent,
    // Mirrors the real wrapper: it delegates to `recordSystemError` and
    // swallows a rejection. A bare pass-through here would make the mock
    // STRICTER than production, so a "caller tolerates a failing recorder"
    // test would be testing the mock's rejection rather than the call site.
    recordSystemErrorSafe: (...args: unknown[]) =>
      recordSystemError(...args).catch(() => undefined),
    recordSystemEventSafe: recordSystemEvent,
  };
});

const freezePlanForDispute = jest.fn(async (..._a: unknown[]) => ({
  bells: [],
  emails: [],
  waiters: { bells: [], emails: [] },
}));
const flushFreezeNotices = jest.fn(async (..._a: unknown[]) => undefined);
const applyDisputeVerdictToBooking = jest.fn(
  async (..._a: unknown[]) => undefined,
);
jest.mock("../../lib/booking/dispute-freeze", () => ({
  freezePlanForDispute: (...a: unknown[]) => freezePlanForDispute(...a),
  flushFreezeNotices: (...a: unknown[]) => flushFreezeNotices(...a),
  applyDisputeVerdictToBooking: (...a: unknown[]) =>
    applyDisputeVerdictToBooking(...a),
}));

jest.mock("../../lib/payments/core/razorpay", () => ({
  __esModule: true,
  razorpayClient: {
    payments: { fetch: (...a: unknown[]) => razorpayPaymentsFetch(...a) },
  },
  getRazorpayClient: () => ({
    payments: { fetch: (...a: unknown[]) => razorpayPaymentsFetch(...a) },
  }),
  withRazorpaySdkTimeout: (_op: string, fn: () => unknown) => fn(),
}));

// Minimal stubs for the rest of utils.ts's import graph so module load works.
jest.mock("../../lib/novu", () => ({
  notifyRefundProcessed: jest.fn(),
  notifyDisputeCreated: jest.fn(),
  notifyDisputeResolved: jest.fn(),
}));
jest.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgInvoicePaid: jest.fn(),
  notifyOrgWalletTopupConfirmed: jest.fn(),
}));
// #1653 — the refund receipt is staged through the tx, and the stub has no user model.
jest.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { WEBHOOK: 3_000 },
  MONEY_EMAIL_TYPES: { REFUND_PROCESSED: "REFUND_PROCESSED" },
  stageRefundProcessedEmail: jest.fn(async () => []),
}));
jest.mock("../../lib/email/send-to-recipients", () => ({
  attemptStaged: jest.fn(),
}));
jest.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: jest.fn(),
}));
jest.mock("../../lib/api/organizations/wallet", () => ({
  confirmTopUp: jest.fn(),
  walletCredit: jest.fn(),
  walletDebit: jest.fn(),
  WalletInsufficientFundsError: class extends Error {},
}));
jest.mock("../../lib/payments/payouts", () => ({
  handlePayoutWebhook: jest.fn(),
  markOrgPayoutCompleted: jest.fn(),
  markOrgPayoutFailed: jest.fn(),
  markOrgPayoutReversed: jest.fn(),
  markConsultantPayoutReversed: jest.fn(),
}));
jest.mock("../../lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: jest.fn(),
  handlePaymentFailure: jest.fn(),
}));
// PM-13 — the SUCCEEDED-refund test only needs to prove a Refund row is
// created; the canonical cascade's money work is owned by refund-operation.test.
jest.mock("../../lib/payments/operations/refund", () => ({
  applyRefundCascade: jest.fn().mockResolvedValue({}),
  mintInvoiceRefundCreditNote: jest.fn(),
  mintRefundCreditNote: jest.fn(),
}));

// In-memory store for the tx stub.
type Row = Record<string, unknown>;
const store: {
  payments: Map<string, Row>;
  disputes: Row[];
  refunds: Row[];
  consultantEarnings: Row[];
} = {
  payments: new Map(),
  disputes: [],
  refunds: [],
  consultantEarnings: [],
};

function txStub() {
  return {
    payment: {
      // #1353 — the handlers resolve by EITHER id now (order id or the gateway
      // payment id), so the stub answers the `OR` shape they actually send.
      findFirst: jest.fn(
        async ({
          where,
        }: {
          where: { OR?: Array<Record<string, string | undefined>> };
        }) => {
          const clauses = where.OR ?? [];
          return (
            Array.from(store.payments.values()).find((p) =>
              clauses.some(
                (clause) =>
                  (clause.paymentIntent !== undefined &&
                    clause.paymentIntent === p.paymentIntent) ||
                  (clause.gatewayPaymentId !== undefined &&
                    clause.gatewayPaymentId === p.gatewayPaymentId),
              ),
            ) ?? null
          );
        },
      ),
      findUnique: jest.fn(async ({ where }: { where: Row }) => {
        // Lookup is by paymentIntent for the B2C path.
        if (where.paymentIntent) {
          return (
            Array.from(store.payments.values()).find(
              (p) => p.paymentIntent === where.paymentIntent,
            ) ?? null
          );
        }
        return store.payments.get(where.id as string) ?? null;
      }),
    },
    dispute: {
      findUnique: jest.fn(
        async ({ where }: { where: Row }) =>
          store.disputes.find((d) => d.disputeId === where.disputeId) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Row }) => {
        store.disputes.push(data);
        return data;
      }),
    },
    refund: {
      findUnique: jest.fn(
        async ({ where }: { where: Row }) =>
          store.refunds.find((r) => r.refundId === where.refundId) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const created = { id: `refund_${store.refunds.length + 1}`, ...data };
        store.refunds.push(created);
        return created;
      }),
      update: jest.fn(async () => ({})),
    },
    consultantEarnings: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      findMany: jest.fn(async () => []),
    },
    // #1008 — org earnings hold/release/refund mirror the consultant side.
    organizationEarnings: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      findMany: jest.fn(async () => []),
      update: jest.fn(async () => ({})),
    },
  };
}

const stub = txStub();
/** Called when a transaction's callback has returned: its commit point. */
const mockCommitted = jest.fn();

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => unknown) => {
      const result = await fn(stub);
      mockCommitted();
      return result;
    },
  },
}));

import {
  handleDisputeCreated,
  handleRefundCreated,
} from "../../app/api/webhooks/utils";

beforeEach(() => {
  jest.clearAllMocks();
  store.payments.clear();
  store.disputes.length = 0;
  store.refunds.length = 0;
  store.consultantEarnings.length = 0;
});

describe("PM-4 — handleDisputeCreated pages when it can't link the dispute", () => {
  it("records a CRITICAL_DISPUTE_UNLINKED system error when the Razorpay fetch throws", async () => {
    razorpayPaymentsFetch.mockRejectedValue(new Error("RZP 500"));

    await handleDisputeCreated(
      "disp_1",
      "pay_charge_1",
      5000,
      "INR",
      "fraudulent",
      "open",
      null,
      true,
    );

    expect(recordSystemError).toHaveBeenCalled();
    const summaries = recordSystemError.mock.calls.map(
      (c) => (c[0] as { summary: string }).summary,
    );
    expect(summaries.some((s) => s.includes("CRITICAL_DISPUTE_UNLINKED"))).toBe(
      true,
    );
    // No dispute row was created (it was dropped) — that's exactly why we page.
    expect(store.disputes).toHaveLength(0);
  });

  it("records a CRITICAL_DISPUTE_UNLINKED system error when no payment matches", async () => {
    // Razorpay fetch succeeds and yields an order_id, but no Payment row maps.
    razorpayPaymentsFetch.mockResolvedValue({ order_id: "order_missing" });

    await handleDisputeCreated(
      "disp_2",
      "pay_charge_2",
      5000,
      "INR",
      "fraudulent",
      "open",
      null,
      true,
    );

    const summaries = recordSystemError.mock.calls.map(
      (c) => (c[0] as { summary: string }).summary,
    );
    expect(summaries.some((s) => s.includes("CRITICAL_DISPUTE_UNLINKED"))).toBe(
      true,
    );
    expect(store.disputes).toHaveLength(0);
  });

  it("does NOT page when the dispute links cleanly to a payment", async () => {
    razorpayPaymentsFetch.mockResolvedValue({ order_id: "order_ok" });
    store.payments.set("pay_db_1", {
      id: "pay_db_1",
      paymentIntent: "order_ok",
      userId: "user_1",
    });

    await handleDisputeCreated(
      "disp_3",
      "pay_charge_3",
      5000,
      "INR",
      "fraudulent",
      "open",
      null,
      true,
    );

    expect(recordSystemError).not.toHaveBeenCalled();
    expect(store.disputes).toHaveLength(1);
  });
});

describe("a dispute freezes the booking its payment bought", () => {
  const open = (disputeId: string, status = "open") =>
    handleDisputeCreated(
      disputeId,
      "pay_charge_f",
      5000,
      "INR",
      "fraudulent",
      status,
      null,
      true,
    );
  beforeEach(() => {
    razorpayPaymentsFetch.mockResolvedValue({ order_id: "order_f" });
    store.payments.set("pay_db_f", {
      id: "pay_db_f",
      paymentIntent: "order_f",
      userId: "user_1",
    });
  });

  it("freezes inside the transaction that records it, tells both sides after the commit, and a replayed webhook does nothing more", async () => {
    await open("disp_f");

    expect(freezePlanForDispute).toHaveBeenCalledTimes(1);
    expect(freezePlanForDispute.mock.calls[0][1]).toMatchObject({
      paymentId: "pay_db_f",
    });
    expect(flushFreezeNotices).toHaveBeenCalledTimes(1);
    // The freeze runs inside the transaction; the notices go out after it commits.
    expect(freezePlanForDispute.mock.invocationCallOrder[0]).toBeLessThan(
      mockCommitted.mock.invocationCallOrder[0],
    );
    expect(flushFreezeNotices.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockCommitted.mock.invocationCallOrder[0],
    );

    // A redelivery meets the live dispute and applies the freeze again; the
    // freeze finds its own mark and has nothing to send.
    freezePlanForDispute.mockResolvedValueOnce(null as never);
    await open("disp_f");

    expect(store.disputes).toHaveLength(1);
    expect(freezePlanForDispute).toHaveBeenCalledTimes(2);
    expect(flushFreezeNotices).toHaveBeenCalledTimes(1);
  });

  it("a redelivery for a live dispute that was recorded without a freeze applies it then", async () => {
    store.disputes.push({
      id: "disp_row_old",
      disputeId: "disp_old",
      status: "UNDER_REVIEW",
      paymentId: "pay_db_f",
    });

    await open("disp_old");

    expect(store.disputes).toHaveLength(1);
    expect(freezePlanForDispute).toHaveBeenCalledTimes(1);
    expect(freezePlanForDispute.mock.calls[0][1]).toMatchObject({
      paymentId: "pay_db_f",
      disputeRowId: "disp_row_old",
    });
    expect(flushFreezeNotices).toHaveBeenCalledTimes(1);
  });

  it("a redelivery for a dispute already decided applies nothing", async () => {
    store.disputes.push({
      id: "disp_row_old",
      disputeId: "disp_old",
      status: "WON",
      paymentId: "pay_db_f",
    });

    await open("disp_old");

    expect(freezePlanForDispute).not.toHaveBeenCalled();
  });

  it("a dispute that arrives already won freezes nothing and ends nothing", async () => {
    await open("disp_won", "won");

    expect(store.disputes).toHaveLength(1);
    expect(freezePlanForDispute).not.toHaveBeenCalled();
    expect(applyDisputeVerdictToBooking).not.toHaveBeenCalled();
  });

  it.each(["lost", "charge_refunded"])(
    "a dispute first seen already %s ends the booking in the transaction that records it",
    async (status) => {
      await open("disp_decided", status);

      expect(freezePlanForDispute).not.toHaveBeenCalled();
      expect(applyDisputeVerdictToBooking).toHaveBeenCalledTimes(1);
      expect(applyDisputeVerdictToBooking.mock.calls[0][1]).toMatchObject({
        paymentId: "pay_db_f",
        settledAs: "lost",
      });
      expect(
        applyDisputeVerdictToBooking.mock.invocationCallOrder[0],
      ).toBeLessThan(mockCommitted.mock.invocationCallOrder[0]);

      // The replay finds the row and applies nothing again.
      await open("disp_decided", status);
      expect(applyDisputeVerdictToBooking).toHaveBeenCalledTimes(1);
    },
  );
});

describe("PM-13 — handleRefundCreated drops orphan refund.failed", () => {
  it("does NOT create a Refund row for refund.failed with no existing refund", async () => {
    store.payments.set("pay_b2c", {
      id: "pay_b2c",
      paymentIntent: "order_b2c",
      userId: "user_2",
      amount: 10000,
    });

    await handleRefundCreated(
      "rfnd_dashboard",
      "order_b2c",
      10000,
      "INR",
      "failed",
    );

    expect(stub.refund.create).not.toHaveBeenCalled();
    expect(store.refunds).toHaveLength(0);
  });

  it("still creates a Refund row for a non-failed (succeeded) refund", async () => {
    store.payments.set("pay_b2c_2", {
      id: "pay_b2c_2",
      paymentIntent: "order_b2c_2",
      // A refund is booked only on a payment that was captured.
      paymentStatus: "SUCCEEDED",
      userId: "user_3",
      amount: 10000,
      organizationId: null,
    });

    await handleRefundCreated(
      "rfnd_ok",
      "order_b2c_2",
      10000,
      "INR",
      "processed",
    );

    expect(stub.refund.create).toHaveBeenCalledTimes(1);
    expect(store.refunds).toHaveLength(1);
    expect(store.refunds[0].refundId).toBe("rfnd_ok");
  });
});

describe("the alert cannot break the dispute path", () => {
  /**
   * The whole point of `recordSystemErrorSafe` is that failing to record a
   * failure never propagates. That matters more here than most: this handler
   * decides whether a disputed payment gets linked, and the gateway has
   * usually been acknowledged by the time these run. A rejection escaping would
   * lose the alert AND the dispute outcome.
   */
  beforeEach(() => {
    recordSystemError.mockReset();
    recordSystemError.mockResolvedValue(undefined);
  });

  it("still resolves, with the same outcome, when the recorder rejects", async () => {
    recordSystemError.mockRejectedValue(new Error("prisma write failed"));

    // The module-level import (line ~196) already holds the real signature;
    // reuse the same call shape the other cases use rather than inventing one.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      await expect(
        handleDisputeCreated(
          "disp_reject",
          "pay_charge_reject",
          5000,
          "INR",
          "fraudulent",
          "open",
          null,
          true,
        ),
      ).resolves.not.toThrow();
      // Give the microtask queue a turn: an unhandled rejection surfaces on the
      // next tick, not synchronously.
      await new Promise((r) => setImmediate(r));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // The rejection must be gone, not merely not-thrown from this call frame.
    expect(unhandled).toEqual([]);
  });
});
