/**
 * @vitest-environment node
 */

/**
 * The captured-amount PARITY CHECK only works if the amount that reaches it is
 * the amount the gateway actually settled. Two doors fed it something else,
 * and a capture below the order then confirmed a FULL booking in silence
 * (silent under-collection):
 *
 *   1. `order.paid` fell back to `order.entity.amount` — the order TOTAL — when
 *      Razorpay shipped no payment entity, so the guard compared the gateway
 *      against itself and always passed.
 *   2. The parity comparison sat BELOW the SUCCEEDED early-return, so a
 *      redelivery returned null before the mismatch was ever examined and the
 *      short-circuit was indistinguishable from agreement.
 *
 * These are end-to-end on purpose: the real `routeCapturedPayment` and the real
 * `handlePaymentSuccess` run, and only the transport edges (signature, dedupe
 * log, DB health) and the prisma/notification graph are mocked. Asserting on
 * the router's arguments alone would pass even if the guard below them were
 * still bypassed, which is exactly the bug being pinned.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/held-times-free";
type PaymentStampArgs = {
  where: { paymentStatus?: string };
  data: {
    paymentStatus?: string;
    description?: string;
    gatewayPaymentId?: string | null;
  };
};

const mockParityState = vi.hoisted(() => ({
  captureException: vi.fn((..._a: unknown[]): unknown => undefined),
  captureMessage: vi.fn((..._a: unknown[]): unknown => undefined),
  paymentUpdateMany: vi.fn(async function (_args: PaymentStampArgs) {
    return { count: 1 };
  }),
  paymentFindUnique: vi.fn((..._a: unknown[]): Promise<unknown> =>
    Promise.resolve(undefined),
  ),
  appointmentFindUnique: vi.fn((..._a: unknown[]): Promise<unknown> =>
    Promise.resolve(undefined),
  ),
  txPaymentUpdate: vi.fn(async function (..._a: unknown[]) {
    return {};
  }),
  trialUpdateMany: vi.fn(async function (..._a: unknown[]) {
    return { count: 1 };
  }),
  trialFindUnique: vi.fn((..._a: unknown[]): unknown => undefined),
  occurrenceFindMany: vi.fn(),
  txExecuteRaw: vi.fn(async (..._a: unknown[]) => 1),
  prismaPaymentUpdate: vi.fn(async function (..._a: unknown[]) {
    return {};
  }),
  createEarningsFromPayment: vi.fn(),
  refundPayment: vi.fn((..._a: unknown[]): Promise<unknown> =>
    Promise.resolve(undefined),
  ),
  refundBookingPayment: vi.fn((..._a: unknown[]): unknown => undefined),
  recordSystemEvent: vi.fn(async (..._a: unknown[]) => undefined),
  validateWebhookMetadata: vi.fn((..._a: unknown[]): unknown => undefined),
}));

const mockParityTx = vi.hoisted(() => ({
  $executeRaw: mockParityState.txExecuteRaw,
  $queryRaw: async () => [{ prior: "0" }],
  payment: {
    findUnique: mockParityState.paymentFindUnique,
    updateMany: mockParityState.paymentUpdateMany,
    update: mockParityState.txPaymentUpdate,
  },
  appointment: { findUnique: mockParityState.appointmentFindUnique },
  trial: {
    updateMany: mockParityState.trialUpdateMany,
    findUnique: mockParityState.trialFindUnique,
  },
  appointmentOccurrence: { findMany: mockParityState.occurrenceFindMany },
}));

// The booking rail's read of a capture's refunds at Razorpay is pinned in the database tier; here nothing is refunded.
vi.mock("../../lib/payments/webhooks/gateway-refunded-capture", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/webhooks/gateway-refunded-capture")
  >("../../lib/payments/webhooks/gateway-refunded-capture")),
  endIfRefundedAtGateway: vi.fn(async () => false),
}));
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  setTag: vi.fn(),
  captureException: (...a: unknown[]) => mockParityState.captureException(...a),
  captureMessage: (...a: unknown[]) => mockParityState.captureMessage(...a),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fmt: (s: TemplateStringsArray) => s.join(""),
  },
  getCurrentScope: () => ({ setTag: vi.fn() }),
}));
// reportSentryError and the shared loggers capture through @sentry/core; share the one mock.
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));

vi.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: async (run: () => unknown) => run(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (run: (tx: unknown) => unknown) => run(mockParityTx),
    payment: {
      update: (...a: unknown[]) =>
        mockParityState.prismaPaymentUpdate(...(a as [never])),
    },
    webhookEvent: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
  },
}));

// Routing reads the app's rows; in this suite every order is a booking payment's.
vi.mock("../../lib/payments/webhooks/capture-rail", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/webhooks/capture-rail")
  >("../../lib/payments/webhooks/capture-rail")),
  resolveCaptureRail: vi.fn(async function () {
    return { rail: "booking" };
  }),
}));

vi.mock("../../lib/payments/payouts", () => ({
  planEarningsForPayment: undefined,
  createEarningsFromPayment: (...a: unknown[]) =>
    mockParityState.createEarningsFromPayment(...a),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  refundPayment: (...a: unknown[]) => mockParityState.refundPayment(...a),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) =>
    mockParityState.refundBookingPayment(...a),
}));
vi.mock("../../lib/email", () => ({
  sendPaymentSuccessEmail: vi.fn(),
  sendPaymentFailedEmail: vi.fn(),
}));
vi.mock("../../lib/novu", () => ({
  notifyPaymentSuccess: vi.fn(),
  notifyPaymentFailed: vi.fn(),
  notifyAppointmentBooked: vi.fn(),
}));
vi.mock("../../lib/referrals/service", () => ({}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { info: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemError: (...a: unknown[]) =>
    mockParityState.recordSystemEvent(...(a as [never])),
  recordSystemErrorSafe: (...a: unknown[]) =>
    mockParityState.recordSystemEvent(...(a as [never])),
  recordSystemEventSafe: (...a: unknown[]) =>
    mockParityState.recordSystemEvent(...(a as [never])),
}));
vi.mock("../../schemas/webhooks/metadata", () => ({
  normalizeLegacySlotKeys: (m: unknown) => m,
  validateWebhookMetadata: (...a: unknown[]) =>
    mockParityState.validateWebhookMetadata(...a),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({}));
vi.mock("../../lib/payments/webhooks/overage-handlers", () => ({
  handleOverageMemberSuccess: vi.fn(),
  handleOverageMemberFailure: vi.fn(),
}));

vi.mock("../../app/api/webhooks/utils", async () => {
  const realHandlers = await vi.importActual<
    typeof import("../../lib/payments/webhooks/handlers")
  >("../../lib/payments/webhooks/handlers");
  const noopAsync = () => vi.fn(async () => undefined);
  return {
    __esModule: true,
    handlePaymentSuccess: realHandlers.handlePaymentSuccess,
    handlePaymentFailure: noopAsync(),
    handleOrgPaymentSuccess: noopAsync(),
    handleOrgPaymentFailure: noopAsync(),
    handleRefundCreated: noopAsync(),
    handleDisputeCreated: noopAsync(),
    handleDisputeUpdated: noopAsync(),
    handleRazorpayPayoutWebhook: noopAsync(),
    DeferSignal: class DeferSignal {},
    isDbHealthy: vi.fn(async () => true),
    logWebhookEvent: vi.fn(async function () {
      return {
        isNew: true,
        claim: { id: "we1" },
      };
    }),
    markWebhookEventProcessed: noopAsync(),
  };
});

import { processRazorpayWebhookEvent } from "../../app/api/webhooks/razorpay-dispatch";
import { expectCaptureLockFirst } from "../fixtures/capture-order-lock";

const {
  captureException,
  paymentUpdateMany,
  paymentFindUnique,
  appointmentFindUnique,
  createEarningsFromPayment,
  refundPayment,
  validateWebhookMetadata,
} = mockParityState;

const pendingPayment = {
  id: "pay1",
  paymentIntent: "pi_capture_1",
  amountPaise: 10000,
  paymentStatus: "PENDING",
  userId: "u1",
  currency: "INR",
  appointmentId: "appt1",
  user: { email: "buyer@example.com", name: "Buyer", learnerProfile: {} },
};

function orderPaidEvent(
  orderTotalPaise: number,
  withPaymentEntity: boolean,
  capturedPaise: number = orderTotalPaise,
) {
  return {
    entity: "event",
    account_id: "acc_1",
    event: "order.paid",
    contains: ["payment"],
    created_at: 1,
    payload: {
      order: {
        entity: {
          id: "order_1",
          entity: "order",
          amount: orderTotalPaise,
          amount_paid: orderTotalPaise,
          amount_due: 0,
          currency: "INR",
          receipt: null,
          offer_id: null,
          status: "paid",
          attempts: 1,
          notes: { appointmentType: "CONSULTATION" },
          created_at: 1,
        },
      },
      ...(withPaymentEntity
        ? {
            payment: { entity: { id: "pay_x", amount: capturedPaise } },
          }
        : {}),
    },
  };
}

function expectNoMismatchStamp() {
  expect(
    paymentUpdateMany.mock.calls.find((c) =>
      String(c[0].data.description ?? "").includes("≠"),
    ),
  ).toBeUndefined();
}

beforeEach(() => {
  vi.clearAllMocks();
  paymentUpdateMany.mockImplementation(async function () {
    return { count: 1 };
  });
  validateWebhookMetadata.mockImplementation(() => undefined);
  refundPayment.mockResolvedValue({ id: "rfnd1" });
  appointmentFindUnique.mockResolvedValue(null);
  paymentFindUnique.mockResolvedValue(pendingPayment);
});

describe("order.paid must not pass the order TOTAL as a captured amount", () => {
  it("withholds the amount when Razorpay ships no payment entity, so it stays PENDING, not faked", async () => {
    paymentFindUnique.mockResolvedValue({
      ...pendingPayment,
      paymentIntent: "order_1",
    });

    await processRazorpayWebhookEvent(
      orderPaidEvent(9999, false) as never,
      "order.paid",
      "evt_rzp_1",
    );

    expectNoMismatchStamp();
    expect(refundPayment).not.toHaveBeenCalled();
    // Settle-only-on-gateway-truth: no captured amount, so the row stays
    // PENDING and the flow returns before any appointment lookup.
    expect(paymentUpdateMany).not.toHaveBeenCalled();
    expect(appointmentFindUnique).not.toHaveBeenCalled();
  });

  it("still uses the payment entity's amount when Razorpay ships one", async () => {
    paymentFindUnique.mockResolvedValue({
      ...pendingPayment,
      paymentIntent: "order_1",
    });

    await processRazorpayWebhookEvent(
      orderPaidEvent(10000, true) as never,
      "order.paid",
      "evt_rzp_2",
    );

    expectNoMismatchStamp();
    expect(appointmentFindUnique).toHaveBeenCalled();
  });
});

describe("a redelivery still re-validates the captured amount", () => {
  const succeededPayment = {
    ...pendingPayment,
    paymentIntent: "order_1",
    paymentStatus: "SUCCEEDED",
    appointmentId: "appt1",
  };

  it("trips the parity check on a mismatched redelivery instead of short-circuiting", async () => {
    paymentFindUnique.mockResolvedValue(succeededPayment);

    await processRazorpayWebhookEvent(
      orderPaidEvent(10000, true, 6000) as never,
      "order.paid",
      "evt_rzp_redeliver_1",
    );

    expectCaptureLockFirst(mockParityState.txExecuteRaw, "order_1");
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(String(captureException.mock.calls[0][0])).toContain(
      "Capture amount mismatch",
    );
    expect(paymentUpdateMany).not.toHaveBeenCalled();
    expect(refundPayment).not.toHaveBeenCalled();
    expect(appointmentFindUnique).not.toHaveBeenCalled();
    expect(createEarningsFromPayment).not.toHaveBeenCalled();
  });

  it("is a no-op on a matching redelivery", async () => {
    paymentFindUnique.mockResolvedValue(succeededPayment);

    await processRazorpayWebhookEvent(
      orderPaidEvent(10000, true) as never,
      "order.paid",
      "evt_rzp_redeliver_2",
    );

    expect(captureException).not.toHaveBeenCalled();
    expect(paymentUpdateMany).not.toHaveBeenCalled();
    expect(refundPayment).not.toHaveBeenCalled();
    expect(appointmentFindUnique).not.toHaveBeenCalled();
    expect(createEarningsFromPayment).not.toHaveBeenCalled();
  });
});
