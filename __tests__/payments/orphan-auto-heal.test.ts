/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: vi.fn(
    (
      await vi.importActual<typeof import("../fixtures/lock-mocks")>(
        "../fixtures/lock-mocks",
      )
    ).runWithLease,
  ),
  CronLockHeldError: class CronLockHeldError extends Error {},
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock("../../lib/appointments/occurrences", () => ({
  liveOccurrenceWhere: {},
}));
vi.mock("../../lib/novu/outbox", () => ({
  attemptTrigger: vi.fn(async function () {
    return { success: true, outcome: "SENT" };
  }),
}));

const mockPaymentFindMany = vi.hoisted(() => vi.fn());
const mockPaymentUpdateMany = vi.hoisted(() => vi.fn());
const mockTxPaymentUpdateMany = vi.hoisted(() => vi.fn());
const mockTrialFindUnique = vi.hoisted(() => vi.fn());
const mockScheduleTrial = vi.hoisted(() => vi.fn());
const mockTxPaymentFind = vi.hoisted(() => vi.fn());
const mockSaleFind = vi.hoisted(() => vi.fn());
const mockPark = vi.hoisted(() => vi.fn());
const mockWalletTopUpFindUnique = vi.hoisted(() => vi.fn());
const mockSystemEventFindFirst = vi.hoisted(() => vi.fn());
const mockConfirmExistingAppointment = vi.hoisted(() => vi.fn());
const mockRefundBookingPayment = vi.hoisted(() => vi.fn());
const mockRecordSystemEvent = vi.hoisted(() => vi.fn());
const mockReportSentryMessage = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findMany: (...a: unknown[]) => mockPaymentFindMany(...a),
      updateMany: (...a: unknown[]) => mockPaymentUpdateMany(...a),
    },
    appointmentOccurrence: { count: async () => 0 },
    walletTopUp: {
      findUnique: (...a: unknown[]) => mockWalletTopUpFindUnique(...a),
    },
    systemEvent: {
      findFirst: (...a: unknown[]) => mockSystemEventFindFirst(...a),
    },
    $transaction: vi.fn((fn: (tx: unknown) => unknown) =>
      fn({
        $executeRaw: async () => 0,
        trial: { findUnique: (...a: unknown[]) => mockTrialFindUnique(...a) },
        appointment: {
          findUniqueOrThrow: async () => ({
            webinarId: null,
            classId: null,
            occurrences: [],
          }),
        },
        payment: {
          findFirst: async () => ({
            amountPaise: 20_000,
            paymentIntent: "order_gateway_1",
            gatewayPaymentId: null,
            createdAt: new Date(),
            capturedAt: null,
            expiresAt: null,
          }),
          updateMany: (...a: unknown[]) => mockTxPaymentUpdateMany(...a),
          findUniqueOrThrow: (...a: unknown[]) => mockTxPaymentFind(...a),
        },
        ledgerTransaction: {
          findFirst: (...a: unknown[]) => mockSaleFind(...a),
        },
      }),
    ),
  },
}));
vi.mock("../../lib/payments/webhooks/handlers", () => ({
  confirmExistingAppointment: (...a: unknown[]) =>
    mockConfirmExistingAppointment(...a),
  scheduleTrialAtCapture: (...a: unknown[]) => mockScheduleTrial(...a),
}));
vi.mock("../../lib/payments/webhooks/late-class-sessions", () => ({
  oweStartedSessions: vi.fn(),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) => mockRefundBookingPayment(...a),
}));
vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({
  postUnappliedReceipt: (...a: unknown[]) => mockPark(...a),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: (...a: unknown[]) => mockRecordSystemEvent(...a),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReportSentryMessage(...a),
  reportSentryError: vi.fn(),
}));

import {
  reconcileOrphanedConfirmations,
  reconcileOrphanedPayments,
} from "../../scripts/payments/reconcile-orphaned-confirmations";

const orphan = (o: Record<string, unknown> = {}) => ({
  id: "pay_orphan_1",
  paymentIntent: "order_gateway_1",
  userId: "user_1",
  createdAt: new Date(Date.now() - 2 * 3_600_000),
  ...o,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockPaymentFindMany.mockResolvedValue([]);
  mockPaymentUpdateMany.mockResolvedValue({ count: 1 });
  mockWalletTopUpFindUnique.mockResolvedValue(null);
  mockSystemEventFindFirst.mockResolvedValue(null);
  mockTrialFindUnique.mockResolvedValue(null);
  mockTxPaymentUpdateMany.mockResolvedValue({ count: 1 });
  mockTxPaymentFind.mockResolvedValue({
    amountPaise: 20_000,
    paymentIntent: "order_gateway_1",
  });
  mockSaleFind.mockResolvedValue(null);
  mockConfirmExistingAppointment.mockResolvedValue({
    capturedAfterTerminal: false,
  });
  mockRefundBookingPayment.mockResolvedValue({
    refundId: "rf_1",
    amountRefundedPaise: 10000,
    rail: "GATEWAY",
  });
  mockRecordSystemEvent.mockResolvedValue(undefined);
});

describe("orphan auto-heal", () => {
  it("refunds a payment with no booking once, under a deterministic key", async () => {
    mockPaymentFindMany.mockImplementation(
      (args: { where?: { createdAt?: unknown } }) =>
        args.where?.createdAt &&
        typeof args.where.createdAt === "object" &&
        "lt" in (args.where.createdAt as object) &&
        !("gte" in (args.where.createdAt as object))
          ? []
          : [orphan()],
    );

    const r = await reconcileOrphanedPayments({ limit: 10 });

    expect(r.refunded).toBe(1);
    expect(mockRefundBookingPayment).toHaveBeenCalledTimes(1);
    expect(mockRefundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay_orphan_1",
        dedupeKey: "orphan-auto:pay_orphan_1",
      }),
    );
    const claimWhere = mockPaymentUpdateMany.mock.calls[0][0].where;
    expect(claimWhere).toMatchObject({
      id: "pay_orphan_1",
      appointmentId: null,
    });
  });

  it("still refunds an orphan that was only partly refunded, and leaves a fully refunded one alone", async () => {
    const cohort = (rows: unknown[]) =>
      mockPaymentFindMany.mockImplementation(
        (args: { where?: { createdAt?: unknown } }) =>
          args.where?.createdAt &&
          typeof args.where.createdAt === "object" &&
          "lt" in (args.where.createdAt as object) &&
          !("gte" in (args.where.createdAt as object))
            ? []
            : rows,
      );

    cohort([orphan({ amountPaise: 10000, refunds: [{ amountPaise: 4000 }] })]);
    expect((await reconcileOrphanedPayments({ limit: 10 })).refunded).toBe(1);

    vi.clearAllMocks();
    mockPaymentUpdateMany.mockResolvedValue({ count: 1 });
    cohort([orphan({ amountPaise: 10000, refunds: [{ amountPaise: 10000 }] })]);
    expect((await reconcileOrphanedPayments({ limit: 10 })).refunded).toBe(0);
    expect(mockRefundBookingPayment).not.toHaveBeenCalled();
  });

  it("excludes by-design side-charges from the cohort query", async () => {
    mockPaymentFindMany.mockResolvedValue([]);

    await reconcileOrphanedPayments({ limit: 10 });

    expect(mockPaymentFindMany).toHaveBeenCalled();
    const where = mockPaymentFindMany.mock.calls[0][0].where;
    expect(where.parentPaymentId).toBeNull();
    expect(where.NOT).toEqual({
      paymentIntent: { startsWith: "overage:" },
    });
    expect(mockRefundBookingPayment).not.toHaveBeenCalled();
    expect(mockConfirmExistingAppointment).not.toHaveBeenCalled();
  });

  it.each([["free_abc123"], ["org_wallet_abc123"]])(
    "never calls the gateway for %s intents",
    async (intent) => {
      mockPaymentFindMany.mockImplementation(
        (args: { where?: { createdAt?: unknown } }) =>
          args.where?.createdAt &&
          typeof args.where.createdAt === "object" &&
          "lt" in (args.where.createdAt as object) &&
          !("gte" in (args.where.createdAt as object))
            ? []
            : [orphan({ paymentIntent: intent })],
      );

      const r = await reconcileOrphanedPayments({ limit: 10 });

      expect(r.nonGatewaySkipped).toBe(1);
      expect(r.refunded).toBe(0);
      expect(mockRefundBookingPayment).not.toHaveBeenCalled();
    },
  );

  it("skips rows owned by the top-up reconciler", async () => {
    mockPaymentFindMany.mockImplementation(
      (args: { where?: { createdAt?: unknown } }) =>
        args.where?.createdAt &&
        typeof args.where.createdAt === "object" &&
        "lt" in (args.where.createdAt as object) &&
        !("gte" in (args.where.createdAt as object))
          ? []
          : [orphan()],
    );
    mockWalletTopUpFindUnique.mockResolvedValue({ id: "topup_1" });

    const r = await reconcileOrphanedPayments({ limit: 10 });

    expect(r.topupSkipped).toBe(1);
    expect(mockRefundBookingPayment).not.toHaveBeenCalled();
    expect(mockConfirmExistingAppointment).not.toHaveBeenCalled();
  });

  it("escrows past-window rows once and never drops them", async () => {
    const stale = orphan({
      id: "pay_stale_1",
      createdAt: new Date(Date.now() - 10 * 24 * 3_600_000),
    });
    mockPaymentFindMany.mockImplementation(
      (args: { where?: { createdAt?: { gte?: Date; lt?: Date } } }) => {
        const range = args.where?.createdAt;
        if (range && "gte" in range) return [];
        return [stale];
      },
    );

    const first = await reconcileOrphanedPayments({ limit: 10 });
    expect(first.escrowed).toBe(1);
    expect(mockRecordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({ correlationId: "orphan-escrow:pay_stale_1" }),
    );
    expect(mockRefundBookingPayment).not.toHaveBeenCalled();
    // The marker lists it on the Stuck tab, under "Paid, but the booking didn’t finish".
    expect(mockPaymentUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "pay_stale_1",
        paymentStatus: "SUCCEEDED",
        appointmentId: null,
      }),
      data: {
        description: expect.stringMatching(/^REQUIRES_MANUAL_RECOVERY:/),
      },
    });

    // A run that crashed after its event still marks the row.
    mockPaymentUpdateMany.mockClear();
    mockSystemEventFindFirst.mockResolvedValue({ id: "ev_1" });
    const second = await reconcileOrphanedPayments({ limit: 10 });
    expect(second.escrowed).toBe(0);
    expect(mockPaymentUpdateMany).toHaveBeenCalledTimes(1);
  });
});

describe("a paid booking whose confirmation never ran", () => {
  it("schedules the unpaid trial it confirmed, yielding to a live hold once its deadline passed", async () => {
    mockPaymentFindMany.mockResolvedValueOnce([
      orphan({ appointmentId: "appt_1" }),
    ]);
    mockTrialFindUnique.mockResolvedValue({
      id: "trial_1",
      status: "AWAITING_PAYMENT",
      paymentDueAt: new Date(Date.now() - 60_000),
    });

    const r = await reconcileOrphanedConfirmations({ limit: 10 });

    expect(mockConfirmExistingAppointment).toHaveBeenCalledWith(
      expect.anything(),
      "appt_1",
      "user_1",
      expect.objectContaining({ holdExpired: true }),
    );
    expect(mockScheduleTrial).toHaveBeenCalledWith(expect.anything(), {
      trialId: "trial_1",
      appointmentId: "appt_1",
      paymentId: "pay_orphan_1",
    });
    expect(r.confirmed).toBe(1);
  });

  it("marks a payment for refund in the commit that refused its trial", async () => {
    mockPaymentFindMany.mockResolvedValueOnce([
      orphan({ appointmentId: "appt_1" }),
    ]);
    mockConfirmExistingAppointment.mockResolvedValueOnce({
      capturedAfterTerminal: false,
      doubleBookingBlocked: true,
      trialClosed: { notice: null },
    });

    const r = await reconcileOrphanedConfirmations({ limit: 10 });

    expect(r).toMatchObject({ confirmed: 0, stillBlocked: 1 });
    expect(mockTxPaymentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "pay_orphan_1" }),
        data: {
          description:
            "Auto-refund pending: double-booking blocked at confirmation. Booking NOT confirmed.",
        },
      }),
    );
    // Its refund returns parked cash, so no revenue is reversed for a sale that never was.
    expect(mockPark).toHaveBeenCalledTimes(1);
    expect(mockPark).toHaveBeenCalledWith(expect.anything(), {
      paymentId: "pay_orphan_1",
      capturedPaise: 20_000,
    });
  });

  it.each([
    [
      "already journalled as a sale",
      () => mockSaleFind.mockResolvedValue({ id: "txn_1" }),
    ],
    [
      "marked by another run",
      () => mockTxPaymentUpdateMany.mockResolvedValue({ count: 0 }),
    ],
    [
      "funded by an organisation",
      () =>
        mockTxPaymentFind.mockResolvedValue({
          amountPaise: 20_000,
          paymentIntent: "org_1",
        }),
    ],
  ])("parks no cash for a refused trial's payment %s", async (_name, given) => {
    given();
    mockPaymentFindMany.mockResolvedValueOnce([
      orphan({ appointmentId: "appt_1" }),
    ]);
    mockConfirmExistingAppointment.mockResolvedValueOnce({
      capturedAfterTerminal: false,
      doubleBookingBlocked: true,
      trialClosed: { notice: null },
    });
    const r = await reconcileOrphanedConfirmations({ limit: 10 });
    expect(r.stillBlocked).toBe(1);
    expect(mockPark).not.toHaveBeenCalled();
  });
});
