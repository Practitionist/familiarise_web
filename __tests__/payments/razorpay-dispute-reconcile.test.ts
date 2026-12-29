/**
 * @vitest-environment node
 */

/**
 * Razorpay disputes reconcile by poll (GET /v1/disputes/:id): a LOST adopted
 * by the poll flips status through the CAS and settles through the shared
 * lost-dispute path, an id-less row resolves via the order join, and gateway
 * failures count toward manual review without crashing the loop. Mocks at the
 * getRazorpayDispute boundary like reconcile-disputes-cas.test.ts.
 */

import "./harness-booking-disputes-only";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));

vi.mock("../../lib/payments/discovery/dispute-discovery", async () =>
  (
    await vi.importActual<typeof import("../fixtures/quiet-discovery")>(
      "../fixtures/quiet-discovery",
    )
  ).quietDisputeDiscoveryModule(),
);

const mockGetDispute = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay-disputes", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/core/razorpay-disputes")
  >("../../lib/payments/core/razorpay-disputes")),
  getRazorpayDispute: (...a: unknown[]) => (mockGetDispute as Mock)(...a),
}));

const mockRazorpayPaymentsFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay", () => ({
  getRazorpayClient: () => ({
    payments: {
      fetch: (...a: unknown[]) => (mockRazorpayPaymentsFetch as Mock)(...a),
    },
  }),
  withRazorpaySdkTimeout: (_op: string, fn: () => unknown) => fn(),
}));

const mockSettleLostDispute = vi.hoisted(() => vi.fn());
const mockEnsureFrozen = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../lib/booking/dispute-freeze", () => ({
  ensurePlanFrozenForDispute: (...a: unknown[]) => mockEnsureFrozen(...a),
}));
vi.mock("../../app/api/webhooks/utils", () => ({
  settleDisputeVerdict: (...a: unknown[]) =>
    (mockSettleLostDispute as Mock)(...a),
}));

const mockRecordSystemErrorSafe = vi.hoisted(() => vi.fn());
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: (...a: unknown[]) =>
    (mockRecordSystemErrorSafe as Mock)(...a),
}));

interface PaymentRow {
  id: string;
  amountPaise: number;
  gatewayPaymentId: string | null;
  paymentIntent: string;
}

interface DisputeRow {
  id: string;
  disputeId: string;
  status: string;
  paymentGateway: string;
  dueAt: Date | null;
  updatedAt: Date;
  evidence: Record<string, unknown> | null;
  amountPaise: number;
  isChargeRefundable: boolean;
  paymentId: string;
  payment: PaymentRow | null;
}

interface EarningRow {
  id: string;
  paymentId: string;
  status: string;
}

const store: {
  disputes: DisputeRow[];
  payments: PaymentRow[];
  earnings: EarningRow[];
} = { disputes: [], payments: [], earnings: [] };

const mockDisputeFindMany = vi.hoisted(() => vi.fn());
const mockDisputeUpdateMany = vi.hoisted(() => vi.fn());
const mockPaymentFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => {
  const db = {
    dispute: {
      findMany: (...a: unknown[]) => (mockDisputeFindMany as Mock)(...a),
      updateMany: (...a: unknown[]) => (mockDisputeUpdateMany as Mock)(...a),
    },
    payment: {
      findFirst: (...a: unknown[]) => (mockPaymentFindFirst as Mock)(...a),
    },
    $transaction: (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { __esModule: true, default: db };
});

import { RazorpayDisputeError } from "../../lib/payments/core/razorpay-disputes";
import { reconcileDisputes } from "../../scripts/disputes/reconcile-disputes";

const STALE = new Date(Date.now() - 48 * 60 * 60 * 1000);

function seedLinkedDispute(overrides?: Partial<DisputeRow>): DisputeRow {
  const payment: PaymentRow = {
    id: "pay_1",
    amountPaise: 10_000,
    gatewayPaymentId: "pay_rzp_1",
    paymentIntent: "order_1",
  };
  const dispute: DisputeRow = {
    id: "row_1",
    disputeId: "disp_1",
    status: "NEEDS_RESPONSE",
    paymentGateway: "RAZORPAY",
    dueAt: null,
    updatedAt: STALE,
    evidence: null,
    amountPaise: 10_000,
    isChargeRefundable: true,
    paymentId: payment.id,
    payment,
    ...overrides,
  };
  store.payments = [payment];
  if (overrides?.payment !== undefined) {
    store.payments = overrides.payment ? [overrides.payment] : [];
  }
  store.disputes = [dispute];
  return dispute;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.disputes = [];
  store.payments = [];
  store.earnings = [];

  // The deadline-window query filters `dueAt.lte`; the stale query takes the rest.
  mockDisputeFindMany.mockImplementation(
    async (args: {
      where: {
        dueAt?: { lte: Date };
        OR?: [unknown, { dueAt: { gt: Date } }];
      };
    }) =>
      store.disputes.filter(
        (d) =>
          [
            "NEEDS_RESPONSE",
            "WARNING_NEEDS_RESPONSE",
            "UNDER_REVIEW",
            "WARNING_UNDER_REVIEW",
          ].includes(d.status) &&
          (args.where.dueAt
            ? d.dueAt !== null && d.dueAt <= args.where.dueAt.lte
            : d.dueAt === null || d.dueAt > args.where.OR![1].dueAt.gt),
      ),
  );
  mockDisputeUpdateMany.mockImplementation(
    async (args: {
      where: { disputeId: string; status: string };
      data: Record<string, unknown>;
    }) => {
      const row = store.disputes.find(
        (d) =>
          d.disputeId === args.where.disputeId &&
          d.status === args.where.status,
      );
      if (!row) return { count: 0 };
      Object.assign(row, args.data);
      return { count: 1 };
    },
  );
  mockPaymentFindFirst.mockImplementation(
    async (args: {
      where: { gatewayPaymentId?: string; paymentIntent?: string };
    }) => {
      if (args.where.gatewayPaymentId) {
        return (
          store.payments.find(
            (p) => p.gatewayPaymentId === args.where.gatewayPaymentId,
          ) ?? null
        );
      }
      if (args.where.paymentIntent) {
        return (
          store.payments.find(
            (p) => p.paymentIntent === args.where.paymentIntent,
          ) ?? null
        );
      }
      return null;
    },
  );
  mockSettleLostDispute.mockImplementation(
    async (_tx: unknown, input: { paymentId: string; disputeId: string }) => {
      for (const e of store.earnings) {
        if (
          e.paymentId === input.paymentId &&
          (e.status === "HELD" || e.status === "PAID")
        ) {
          e.status = "REFUNDED";
        }
      }
      return { expertClawbackPage: null };
    },
  );
});

describe("razorpay dispute reconcile", () => {
  it("a LOST via poll flips status and settles, and a re-poll is a no-op", async () => {
    seedLinkedDispute();
    store.earnings = [{ id: "ce_1", paymentId: "pay_1", status: "HELD" }];
    mockGetDispute.mockResolvedValue({
      disputeId: "disp_1",
      status: "lost",
      evidence: {},
      isChargeRefundable: false,
      dueAt: undefined,
      paymentId: "pay_rzp_1",
      amountDeductedPaise: null,
    });

    const first = await reconcileDisputes();

    expect(first.reconciledCount).toBe(1);
    expect(first.errors).toEqual([]);
    expect(store.disputes[0].status).toBe("LOST");
    expect(mockSettleLostDispute).toHaveBeenCalledTimes(1);
    expect(mockSettleLostDispute).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ disputeId: "disp_1", paymentId: "pay_1" }),
      "LOST",
      null,
    );
    expect(store.earnings[0].status).toBe("REFUNDED");
    expect(mockRazorpayPaymentsFetch).not.toHaveBeenCalled();

    const second = await reconcileDisputes();

    expect(second.totalProcessed).toBe(0);
    expect(second.reconciledCount).toBe(0);
    expect(mockSettleLostDispute).toHaveBeenCalledTimes(1);
    expect(second.errors).toEqual([]);
  });

  it("a dispute the gateway still shows open has the freeze applied, whether or not it was frozen before", async () => {
    seedLinkedDispute();
    mockGetDispute.mockResolvedValue({
      disputeId: "disp_1",
      status: "open",
      evidence: {},
      isChargeRefundable: true,
      dueAt: undefined,
      paymentId: "pay_rzp_1",
      amountDeductedPaise: null,
    });

    await reconcileDisputes();

    expect(mockEnsureFrozen).toHaveBeenCalledTimes(1);
    expect(mockEnsureFrozen).toHaveBeenCalledWith({
      paymentId: "pay_1",
      disputeRowId: "row_1",
    });
  });

  it("a LOST via poll records what the bank took in the status write and applies no freeze", async () => {
    seedLinkedDispute();
    mockGetDispute.mockResolvedValue({
      disputeId: "disp_1",
      status: "lost",
      evidence: {},
      isChargeRefundable: false,
      dueAt: undefined,
      paymentId: "pay_rzp_1",
      amountDeductedPaise: 14_000,
    });

    await reconcileDisputes();

    expect(mockDisputeUpdateMany.mock.calls[0][0]).toMatchObject({
      where: { disputeId: "disp_1", status: "NEEDS_RESPONSE" },
      // Capped at the 10,000 disputed.
      data: { status: "LOST", deductedAmountPaise: 10_000 },
    });
    expect(mockSettleLostDispute).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ disputeId: "disp_1" }),
      "LOST",
      14_000,
    );
    expect(mockEnsureFrozen).not.toHaveBeenCalled();
  });

  it("a verdict polled in USD adopts nothing, settles nothing and fails the dispute", async () => {
    seedLinkedDispute();
    const env = { ...process.env };
    process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
    process.env.RAZORPAY_SECRET = "dummy";
    const { getRazorpayDispute } = await vi.importActual<
      typeof import("../../lib/payments/core/razorpay-disputes")
    >("../../lib/payments/core/razorpay-disputes");
    mockGetDispute.mockImplementation(getRazorpayDispute);
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "disp_1",
        payment_id: "pay_rzp_1",
        status: "lost",
        currency: "USD",
        amount_deducted: 5_000,
      }),
    );

    const result = await reconcileDisputes();
    fetched.mockRestore();
    process.env = env;

    expect(store.disputes[0].status).toBe("NEEDS_RESPONSE");
    expect(mockSettleLostDispute).not.toHaveBeenCalled();
    expect(result.razorpayManualReviewCount).toBe(1);
    expect(result.errors).toEqual([
      "Dispute disp_1: Unsupported currency code from gateway: USD",
    ]);
  });

  it("an id-less row resolves through the order join", async () => {
    const payment: PaymentRow = {
      id: "pay_9",
      amountPaise: 5_000,
      gatewayPaymentId: null,
      paymentIntent: "order_9",
    };
    store.payments = [payment];
    store.disputes = [
      {
        id: "row_9",
        disputeId: "disp_9",
        status: "NEEDS_RESPONSE",
        paymentGateway: "RAZORPAY",
        dueAt: null,
        updatedAt: STALE,
        evidence: null,
        amountPaise: 5_000,
        isChargeRefundable: true,
        paymentId: payment.id,
        payment,
      },
    ];
    mockGetDispute.mockResolvedValue({
      disputeId: "disp_9",
      status: "lost",
      evidence: {},
      isChargeRefundable: false,
      dueAt: undefined,
      paymentId: "pay_rzp_9",
      amountDeductedPaise: null,
    });
    mockRazorpayPaymentsFetch.mockResolvedValue({ order_id: "order_9" });

    const result = await reconcileDisputes();

    expect(mockRazorpayPaymentsFetch).toHaveBeenCalledWith("pay_rzp_9");
    expect(store.disputes[0].status).toBe("LOST");
    expect(mockSettleLostDispute).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ disputeId: "disp_9", paymentId: "pay_9" }),
      "LOST",
      null,
    );
    expect(result.errors).toEqual([]);
  });

  it("a gateway throw counts toward manual review without crashing the loop", async () => {
    const paymentB: PaymentRow = {
      id: "pay_b",
      amountPaise: 7_000,
      gatewayPaymentId: "pay_rzp_b",
      paymentIntent: "order_b",
    };
    store.payments = [paymentB];
    store.disputes = [
      {
        id: "row_a",
        disputeId: "disp_a",
        status: "NEEDS_RESPONSE",
        paymentGateway: "RAZORPAY",
        dueAt: null,
        updatedAt: STALE,
        evidence: null,
        amountPaise: 3_000,
        isChargeRefundable: true,
        paymentId: "missing",
        payment: null,
      },
      {
        id: "row_b",
        disputeId: "disp_b",
        status: "NEEDS_RESPONSE",
        paymentGateway: "RAZORPAY",
        dueAt: null,
        updatedAt: STALE,
        evidence: null,
        amountPaise: 7_000,
        isChargeRefundable: true,
        paymentId: paymentB.id,
        payment: paymentB,
      },
    ];
    mockGetDispute.mockImplementation(async (disputeId: string) => {
      if (disputeId === "disp_a") throw new Error("gateway timeout");
      return {
        disputeId,
        status: "under_review",
        evidence: {},
        isChargeRefundable: true,
        dueAt: undefined,
        paymentId: "pay_rzp_b",
      };
    });

    const result = await reconcileDisputes();

    expect(result.razorpayManualReviewCount).toBe(1);
    expect(result.errors).toEqual(["Dispute disp_a: gateway timeout"]);
    expect(result.success).toBe(false);
    expect(result.reconciledCount).toBe(1);
    expect(store.disputes[1].status).toBe("UNDER_REVIEW");
  });

  it("an unknown gateway id is flagged for manual review, not retried as an error", async () => {
    seedLinkedDispute();
    mockGetDispute.mockRejectedValue(
      new RazorpayDisputeError(
        "The id provided does not exist",
        "GATEWAY_REFUSED",
        409,
        "BAD_REQUEST_ERROR",
        "input_validation_failed",
      ),
    );

    const result = await reconcileDisputes();

    expect(result.razorpayManualReviewCount).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
    expect(store.disputes[0].status).toBe("NEEDS_RESPONSE");
    expect(store.disputes[0].evidence).toMatchObject({
      reconciliation_note: expect.stringContaining("unknown at Razorpay"),
    });
    expect(mockSettleLostDispute).not.toHaveBeenCalled();
  });
});
