/**
 * @vitest-environment node
 */

/**
 * A capture, and a failed attempt, is routed to the rail its order belongs to
 * by the rows the app wrote for that order. The gateway's notes are compared
 * with that answer and never replace it.
 */

// The booking rail's read of a capture's refunds at Razorpay is pinned in the database tier; here nothing is refunded.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/payments/webhooks/gateway-refunded-capture", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/webhooks/gateway-refunded-capture")
  >("../../lib/payments/webhooks/gateway-refunded-capture")),
  endIfRefundedAtGateway: vi.fn(async () => false),
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  setTag: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  getCurrentScope: () => ({ setTag: vi.fn() }),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fmt: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((acc, s, i) => acc + s + String(values[i] ?? ""), ""),
  },
}));

const handlePaymentSuccess = vi.hoisted(() => vi.fn());
const handlePaymentFailure = vi.hoisted(() => vi.fn());
const handleOrgPaymentSuccess = vi.hoisted(() => vi.fn());
const handleOrgPaymentFailure = vi.hoisted(() => vi.fn());
vi.mock("../../app/api/webhooks/utils", () => ({
  __esModule: true,
  handlePaymentSuccess: (...a: unknown[]) => handlePaymentSuccess(...a),
  handlePaymentFailure: (...a: unknown[]) => handlePaymentFailure(...a),
  handleOrgPaymentSuccess: (...a: unknown[]) => handleOrgPaymentSuccess(...a),
  handleOrgPaymentFailure: (...a: unknown[]) => handleOrgPaymentFailure(...a),
  handleRefundCreated: vi.fn(),
  handleDisputeCreated: vi.fn(),
  handleDisputeUpdated: vi.fn(),
  handleRazorpayPayoutWebhook: vi.fn(),
  markWebhookEventProcessed: vi.fn(),
  DeferSignal: class DeferSignal {},
}));

const handleOverageMemberSuccess = vi.hoisted(() => vi.fn());
const handleOverageMemberFailure = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/webhooks/overage-handlers", () => ({
  handleOverageMemberSuccess: (...a: unknown[]) =>
    handleOverageMemberSuccess(...a),
  handleOverageMemberFailure: (...a: unknown[]) =>
    handleOverageMemberFailure(...a),
}));
const handleDigitalProductPurchaseSuccess = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/webhooks/digital-product-purchase", () => ({
  handleDigitalProductPurchaseSuccess: (...a: unknown[]) =>
    handleDigitalProductPurchaseSuccess(...a),
  handleDigitalProductPurchaseFailure: vi.fn(),
}));
vi.mock("../../lib/payments/payouts/reverse-penny-drop", () => ({
  handleFundAccountValidationWebhook: vi.fn(),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  getRazorpayClient: () => null,
  withRazorpaySdkTimeout: (_op: string, call: () => unknown) => call(),
}));
vi.mock("../../lib/payments/ledger/gateway-fee", () => ({
  postGatewayFee: vi.fn(),
}));
vi.mock("../../lib/payments/payer-instruments", () => ({
  recordPayerInstruments: vi.fn(),
}));
const reportSentryMessage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: (...a: unknown[]) => reportSentryMessage(...a),
  errorMessageOf: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
const paymentRow = vi.hoisted(() => vi.fn());
const digitalRow = vi.hoisted(() => vi.fn());
const invoiceRow = vi.hoisted(() => vi.fn());
const topUpRows = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findUnique: (...a: unknown[]) => paymentRow(...a) },
    digitalProductPurchase: {
      findUnique: (...a: unknown[]) => digitalRow(...a),
    },
    organizationInvoice: { findUnique: (...a: unknown[]) => invoiceRow(...a) },
    walletTopUp: { findUnique: (...a: unknown[]) => topUpRows(...a) },
    webhookEvent: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  },
}));

import {
  processRazorpayWebhookEvent,
  routeCapturedPayment,
} from "../../app/api/webhooks/razorpay-dispatch";
import {
  railNamedByNotes,
  resolveCaptureRail,
} from "../../lib/payments/webhooks/capture-rail";
import prisma from "../../lib/prisma";
import { CaptureTimeUnknownError } from "../../lib/payments/webhooks/capture-time";

const ORDER = "order_TestOrder00001";
const PAY = "pay_TestPay0000001";

/** The top-up row whose stamped gatewayOrderId is `gatewayOrderId`, found only by that exact id. */
const mintedTopUp = (gatewayOrderId: string, key: string) =>
  topUpRows.mockImplementation(
    async ({ where }: { where: { gatewayOrderId: string } }) =>
      where.gatewayOrderId === gatewayOrderId
        ? {
            clientIdempotencyKey: key,
            amountPaise: 50_000,
            billingAccountId: "ba-1",
            billingAccount: { ownerOrgId: "org-1" },
          }
        : null,
  );

/** The signed event's own time, which every rail that dates the money is handed. */
const CAPTURE_TIME = {
  kind: "signed_event" as const,
  at: new Date("2026-03-31T18:20:00.000Z"),
};

/** A capture as a door hands it over; the notes default to what an empty payment entity carries. */
const capture = (notes: Record<string, string> = {}) =>
  routeCapturedPayment({
    orderId: ORDER,
    notes,
    amountPaise: 50_000,
    currency: "INR",
    gatewayPaymentId: PAY,
    captureTime: CAPTURE_TIME,
  });

beforeEach(() => {
  vi.clearAllMocks();
  paymentRow.mockResolvedValue(null);
  digitalRow.mockResolvedValue(null);
  invoiceRow.mockResolvedValue(null);
  topUpRows.mockResolvedValue(null);
});

describe("a capture whose payment carries no notes", () => {
  it("settles an overage side payment on the overage rail", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: "pay-parent" });

    await capture();

    expect(handleOverageMemberSuccess).toHaveBeenCalledWith(
      ORDER,
      50_000,
      PAY,
      undefined,
      CAPTURE_TIME,
    );
    expect(handlePaymentSuccess).not.toHaveBeenCalled();
  });

  it("credits a wallet top-up from its own row", async () => {
    mintedTopUp(ORDER, "we_1");

    await capture();

    expect(handleOrgPaymentSuccess).toHaveBeenCalledWith(
      {
        type: "credit_purchase",
        walletEntryOrderId: "we_1",
        organizationId: "org-1",
        billingAccountId: "ba-1",
        amountPaise: "50000",
      },
      PAY,
      50_000,
      ORDER,
      CAPTURE_TIME,
    );
    expect(handlePaymentSuccess).not.toHaveBeenCalled();
  });

  it("does not match a top-up whose minted order only shares the prefix", async () => {
    mintedTopUp(`${ORDER}X`, "we_other");

    await capture();

    expect(handleOrgPaymentSuccess).not.toHaveBeenCalled();
    expect(handlePaymentSuccess).toHaveBeenCalled();
  });

  it("pays an organisation invoice from the invoice that minted the order", async () => {
    invoiceRow.mockResolvedValue({ id: "inv-1", organizationId: "org-1" });

    await capture();

    expect(invoiceRow).toHaveBeenCalledWith(
      expect.objectContaining({ where: { providerPaymentOrderId: ORDER } }),
    );
    expect(handleOrgPaymentSuccess).toHaveBeenCalledWith(
      { type: "invoice_payment", invoiceId: "inv-1", organizationId: "org-1" },
      PAY,
      50_000,
      ORDER,
      CAPTURE_TIME,
    );
  });

  it("confirms a booking payment through the one booking writer", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: null });

    await capture();

    expect(handlePaymentSuccess).toHaveBeenCalledWith(ORDER, {}, 50_000, PAY, {
      currency: "INR",
      captureTime: CAPTURE_TIME,
    });
  });
});

describe("the instrument the gateway names", () => {
  const upiCapture = () =>
    routeCapturedPayment({
      orderId: ORDER,
      notes: {},
      amountPaise: 50_000,
      currency: "INR",
      gatewayPaymentId: PAY,
      method: "upi",
    });

  it("rides to the booking writer", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: null });

    await upiCapture();

    expect(handlePaymentSuccess).toHaveBeenCalledWith(ORDER, {}, 50_000, PAY, {
      currency: "INR",
      method: "upi",
    });
  });

  it("rides to the overage writer", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: "pay-parent" });

    await upiCapture();

    expect(handleOverageMemberSuccess).toHaveBeenCalledWith(
      ORDER,
      50_000,
      PAY,
      "upi",
      undefined,
    );
  });
});

describe("when the gateway took the money", () => {
  const PAID_AT_SECONDS = 1_764_000_000;

  it("rides from the door to the booking writer", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: null });
    const captureTime = {
      kind: "payment_started" as const,
      at: new Date(PAID_AT_SECONDS * 1000),
    };

    await routeCapturedPayment({
      orderId: ORDER,
      notes: {},
      amountPaise: 50_000,
      currency: "INR",
      gatewayPaymentId: PAY,
      captureTime,
    });

    expect(handlePaymentSuccess).toHaveBeenCalledWith(ORDER, {}, 50_000, PAY, {
      captureTime,
      currency: "INR",
    });
  });

  it("is the payment.captured event's signed time, not when its payment started", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: null });

    await processRazorpayWebhookEvent(
      {
        entity: "event",
        account_id: "acc_1",
        event: "payment.captured",
        contains: ["payment"],
        created_at: PAID_AT_SECONDS + 500,
        payload: {
          payment: {
            entity: {
              id: PAY,
              amount: 50_000,
              currency: "INR",
              status: "captured",
              order_id: ORDER,
              notes: [],
              created_at: PAID_AT_SECONDS,
            },
          },
        },
      },
      "payment.captured",
      "evt-captured",
    );

    expect(handlePaymentSuccess).toHaveBeenCalledWith(ORDER, {}, 50_000, PAY, {
      captureTime: {
        kind: "signed_event",
        at: new Date((PAID_AT_SECONDS + 500) * 1000),
      },
      currency: "INR",
    });
  });
});

describe("a stored capture re-driven without its envelope time", () => {
  it("passes only the payment's start, and defers the event while its capture time is unproven", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: null });
    handlePaymentSuccess.mockRejectedValueOnce(
      new CaptureTimeUnknownError(ORDER),
    );
    const { markWebhookEventProcessed } =
      (await import("../../app/api/webhooks/utils")) as unknown as {
        markWebhookEventProcessed: Mock;
      };

    await processRazorpayWebhookEvent(
      {
        entity: "event",
        account_id: "swept",
        event: "payment.captured",
        contains: ["payment"],
        payload: {
          payment: {
            entity: {
              id: PAY,
              amount: 50_000,
              currency: "INR",
              status: "captured",
              order_id: ORDER,
              notes: [],
              created_at: 1_764_000_000,
            },
          },
        },
      },
      "payment.captured",
      "evt-legacy",
    );

    expect(handlePaymentSuccess).toHaveBeenCalledWith(ORDER, {}, 50_000, PAY, {
      captureTime: {
        kind: "payment_started",
        at: new Date(1_764_000_000 * 1000),
      },
      currency: "INR",
    });
    expect(markWebhookEventProcessed).not.toHaveBeenCalled();
    expect(prisma.webhookEvent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { deferCount: { increment: 1 } } }),
    );
  });
});

describe("a capture event whose envelope time is unreadable", () => {
  it.each([0, 1_764_000_060.5])(
    "is handled with only the payment's start, not rejected (%s)",
    async (envelopeTime) => {
      paymentRow.mockResolvedValue({ parentPaymentId: null });

      await processRazorpayWebhookEvent(
        {
          entity: "event",
          account_id: "acc_1",
          event: "payment.captured",
          contains: ["payment"],
          created_at: envelopeTime,
          payload: {
            payment: {
              entity: {
                id: PAY,
                amount: 50_000,
                currency: "INR",
                status: "captured",
                order_id: ORDER,
                notes: [],
                created_at: 1_764_000_000,
              },
            },
          },
        },
        "payment.captured",
        "evt-bad-time",
      );

      expect(handlePaymentSuccess).toHaveBeenCalledWith(
        ORDER,
        {},
        50_000,
        PAY,
        {
          captureTime: {
            kind: "payment_started",
            at: new Date(1_764_000_000 * 1000),
          },
          currency: "INR",
        },
      );
    },
  );
});

describe("notes that disagree with the order's row", () => {
  it("the row wins and the disagreement is reported once", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: null });

    await capture({ type: "credit_purchase", walletEntryOrderId: "we_forged" });

    expect(handlePaymentSuccess).toHaveBeenCalled();
    expect(handleOrgPaymentSuccess).not.toHaveBeenCalled();
    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
    expect(reportSentryMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        extra: {
          orderId: ORDER,
          rowRail: "booking",
          notesRail: "wallet_top_up",
        },
      }),
    );
  });

  it("notes that agree with the row report nothing", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: "pay-parent" });

    await capture({ type: "overage_member" });

    expect(handleOverageMemberSuccess).toHaveBeenCalled();
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });
});

describe("a replaced overage order's tombstone", () => {
  it("goes to the booking writer, which refunds it, with or without notes and with no conflict report", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: null });

    await capture({ type: "overage_member" });
    await capture();

    expect(handlePaymentSuccess).toHaveBeenCalledTimes(2);
    expect(handleOverageMemberSuccess).not.toHaveBeenCalled();
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });
});

describe("an order no row names", () => {
  it("keeps the standalone sale's own orphan handling when the notes name it", async () => {
    const notes = { type: "digital_product_purchase", userId: "u-1" };

    await capture(notes);

    expect(handleDigitalProductPurchaseSuccess).toHaveBeenCalledWith(
      ORDER,
      PAY,
      notes,
      50_000,
      undefined,
      CAPTURE_TIME,
      "INR",
    );
  });

  it("otherwise goes to the booking writer, which adopts or refuses it", async () => {
    await capture();

    expect(handlePaymentSuccess).toHaveBeenCalledWith(ORDER, {}, 50_000, PAY, {
      currency: "INR",
      captureTime: CAPTURE_TIME,
    });
  });
});

describe("a capture whose notes name a recording purchase", () => {
  const notes = { type: "recording_purchase", recordingId: "rec-1" };

  it("names no rail: no row or note type selects one", async () => {
    expect(railNamedByNotes(notes)).toBeNull();
    expect(railNamedByNotes({ type: "not_a_rail" })).toBeNull();
    await expect(resolveCaptureRail(prisma, ORDER)).resolves.toEqual({
      rail: "unknown",
    });
  });

  it("is handled exactly as an unrecognised note type: the booking writer adopts or refuses it", async () => {
    await capture(notes);
    await capture({ type: "not_a_rail" });

    expect(handlePaymentSuccess).toHaveBeenNthCalledWith(
      1,
      ORDER,
      notes,
      50_000,
      PAY,
      { currency: "INR", captureTime: CAPTURE_TIME },
    );
    expect(handlePaymentSuccess).toHaveBeenNthCalledWith(
      2,
      ORDER,
      { type: "not_a_rail" },
      50_000,
      PAY,
      { currency: "INR", captureTime: CAPTURE_TIME },
    );
    expect(handleDigitalProductPurchaseSuccess).not.toHaveBeenCalled();
    expect(handleOrgPaymentSuccess).not.toHaveBeenCalled();
    expect(handleOverageMemberSuccess).not.toHaveBeenCalled();
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });

  it("on a booking order's row still settles as the booking, with no conflict report", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: null });

    await capture(notes);

    expect(handlePaymentSuccess).toHaveBeenCalledWith(
      ORDER,
      notes,
      50_000,
      PAY,
      { currency: "INR", captureTime: CAPTURE_TIME },
    );
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });

  it("fails an order whose notes name a recording purchase as the booking writer would", async () => {
    await processRazorpayWebhookEvent(
      {
        entity: "event",
        account_id: "acc_1",
        event: "payment.failed",
        contains: ["payment"],
        created_at: 1,
        payload: {
          payment: {
            entity: {
              id: PAY,
              amount: 50_000,
              currency: "INR",
              status: "failed",
              order_id: ORDER,
              notes: { type: "recording_purchase", recordingId: "rec-1" },
            },
          },
        },
      },
      "payment.failed",
      "evt-failed-replay",
    );

    expect(handlePaymentFailure).toHaveBeenCalledWith(ORDER, undefined, PAY);
  });
});

describe("a failed attempt whose payment carries no notes", () => {
  const failed = () =>
    processRazorpayWebhookEvent(
      {
        entity: "event",
        account_id: "acc_1",
        event: "payment.failed",
        contains: ["payment"],
        created_at: 1,
        payload: {
          payment: {
            entity: {
              id: PAY,
              amount: 50_000,
              currency: "INR",
              status: "failed",
              order_id: ORDER,
              notes: [],
            },
          },
        },
      },
      "payment.failed",
      "evt-failed",
    );

  it("fails an overage side payment on the overage rail", async () => {
    paymentRow.mockResolvedValue({ parentPaymentId: "pay-parent" });

    await failed();

    expect(handleOverageMemberFailure).toHaveBeenCalledWith(ORDER);
    expect(handlePaymentFailure).not.toHaveBeenCalled();
  });

  it("records a wallet top-up failure against the top-up row", async () => {
    mintedTopUp(ORDER, "we_1");

    await failed();

    expect(handleOrgPaymentFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "credit_purchase",
        walletEntryOrderId: "we_1",
      }),
      PAY,
    );
    expect(handlePaymentFailure).not.toHaveBeenCalled();
  });
});
