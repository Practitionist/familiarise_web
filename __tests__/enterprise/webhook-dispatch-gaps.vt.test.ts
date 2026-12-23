/**
 * @vitest-environment node
 */

/**
 * Regression coverage for the webhook dispatch gaps found in the #789 audit.
 *
 * Each block asserts the CORRECT routing. Before the dispatch-switch fixes in
 * razorpay-dispatch.ts these assertions fail (the events fall through to the
 * `default` "unhandled" branch and the handler is never called); after the fix
 * they pass. The handlers themselves are mocked so we are testing routing only.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { processRazorpayWebhookEvent } from "../../app/api/webhooks/razorpay-dispatch";

const handleRazorpayPayoutWebhook = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
const handleDisputeUpdated = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
const markWebhookEventProcessed = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
const handlePaymentSuccess = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
const handleRefundCreated = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);

// The booking rail's read of a capture's refunds at Razorpay is pinned in the database tier; here nothing is refunded.
vi.mock("../../lib/payments/webhooks/gateway-refunded-capture", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/webhooks/gateway-refunded-capture")
  >("../../lib/payments/webhooks/gateway-refunded-capture")),
  endIfRefundedAtGateway: vi.fn(async () => false),
}));
vi.mock("../../app/api/webhooks/utils", () => ({
  DeferSignal: undefined,
  __esModule: true,
  handlePaymentFailure: vi.fn(),
  handlePaymentSuccess: (...args: unknown[]) => handlePaymentSuccess(...args),
  handleOrgPaymentSuccess: vi.fn(),
  handleOrgPaymentFailure: vi.fn(),
  handleRefundCreated: (...args: unknown[]) => handleRefundCreated(...args),
  handleDisputeCreated: vi.fn(),
  handleDisputeUpdated: (...args: unknown[]) => handleDisputeUpdated(...args),
  markWebhookEventProcessed: (...args: unknown[]) =>
    markWebhookEventProcessed(...args),
  handleRazorpayPayoutWebhook: (...args: unknown[]) =>
    handleRazorpayPayoutWebhook(...args),
}));

// Routing reads the app's rows; in this suite handlers are mocked and every order is a booking payment's.
vi.mock("../../lib/payments/webhooks/capture-rail", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/webhooks/capture-rail")
  >("../../lib/payments/webhooks/capture-rail")),
  resolveCaptureRail: vi.fn(async function () {
    return { rail: "booking" };
  }),
}));

vi.mock("../../lib/payments/webhooks/overage-handlers", () => ({
  __esModule: true,
  handleOverageMemberSuccess: vi.fn(),
  handleOverageMemberFailure: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

function payoutEnvelope(status: string) {
  return {
    event: `payout.${status}`,
    payload: { payout: { entity: { id: "pout_test_1", status } } },
  };
}

function disputeEnvelope(suffix: string, status: string) {
  return {
    event: `payment.dispute.${suffix}`,
    payload: { dispute: { entity: { id: "disp_test_1", status } } },
  };
}

describe("RazorpayX payout.* routing and status_details fallback", () => {
  it("routes payout.failed to the payout reconciler (not the default drop)", async () => {
    await processRazorpayWebhookEvent(
      payoutEnvelope("failed") as never,
      "payout.failed",
      "payout.failed:pout_test_1",
    );
    expect(handleRazorpayPayoutWebhook).toHaveBeenCalledWith(
      "payout.failed",
      expect.objectContaining({ id: "pout_test_1", status: "failed" }),
    );
  });

  it("falls back to status_details.description when top-level failure_reason is null", async () => {
    await processRazorpayWebhookEvent(
      {
        event: "payout.failed",
        payload: {
          payout: {
            entity: {
              id: "pout_test_status_details",
              status: "failed",
              failure_reason: null,
              status_details: {
                description: "IMPS is not enabled on beneficiary account",
                source: "beneficiary_bank",
                reason: "imps_not_allowed",
              },
            },
          },
        },
      } as never,
      "payout.failed",
      "payout.failed:pout_test_status_details",
    );
    expect(handleRazorpayPayoutWebhook).toHaveBeenCalledWith(
      "payout.failed",
      expect.objectContaining({
        id: "pout_test_status_details",
        status: "failed",
        failure_reason: "IMPS is not enabled on beneficiary account",
        failure: {
          code: "imps_not_allowed",
          source: "beneficiary_bank",
          gatewayStatus: "failed",
        },
      }),
    );
  });

  it("routes payout.initiated (status=processing) and payout.updated to handleRazorpayPayoutWebhook", async () => {
    await processRazorpayWebhookEvent(
      {
        event: "payout.initiated",
        payload: {
          payout: {
            entity: {
              id: "pout_test_init",
              status: "processing",
              reference_id: "cpout_row_1",
            },
          },
        },
      } as never,
      "payout.initiated",
      "payout.initiated:pout_test_init",
    );
    expect(handleRazorpayPayoutWebhook).toHaveBeenCalledWith(
      "payout.initiated",
      expect.objectContaining({
        id: "pout_test_init",
        status: "processing",
        reference_id: "cpout_row_1",
      }),
    );

    await processRazorpayWebhookEvent(
      {
        event: "payout.updated",
        payload: {
          payout: {
            entity: {
              id: "pout_test_upd",
              status: "processed",
              utr: "UTR123456789",
            },
          },
        },
      } as never,
      "payout.updated",
      "payout.updated:pout_test_upd",
    );
    expect(handleRazorpayPayoutWebhook).toHaveBeenCalledWith(
      "payout.updated",
      expect.objectContaining({
        id: "pout_test_upd",
        status: "processed",
        utr: "UTR123456789",
      }),
    );
  });
});

describe("dispute lifecycle event routing", () => {
  it("routes payment.dispute.under_review to handleDisputeUpdated", async () => {
    await processRazorpayWebhookEvent(
      disputeEnvelope("under_review", "under_review") as never,
      "payment.dispute.under_review",
      "payment.dispute.under_review:disp_test_1",
    );
    expect(handleDisputeUpdated).toHaveBeenCalledWith(
      "disp_test_1",
      "under_review",
      null,
      null,
      null,
      null,
      "payment.dispute.under_review:disp_test_1",
      undefined,
    );
  });

  it("routes payment.dispute.action_required to handleDisputeUpdated", async () => {
    await processRazorpayWebhookEvent(
      disputeEnvelope("action_required", "action_required") as never,
      "payment.dispute.action_required",
      "payment.dispute.action_required:disp_test_1",
    );
    expect(handleDisputeUpdated).toHaveBeenCalledWith(
      "disp_test_1",
      "action_required",
      null,
      null,
      null,
      null,
      "payment.dispute.action_required:disp_test_1",
      undefined,
    );
  });
});

describe("schema mismatch ends terminal", () => {
  it("stamps a payment.captured payload missing required fields with the permanent: prefix once its retry window has passed", async () => {
    // A money event is re-driven for a day, not for the 168-hour give-up window.
    await processRazorpayWebhookEvent(
      {
        event: "payment.captured",
        payload: { payment: { entity: { id: "pay_S4Priya00000001" } } },
      },
      "payment.captured",
      "payment.captured:pay_S4Priya00000001",
      undefined,
      new Date(Date.now() - 25 * 3_600_000),
    );
    expect(markWebhookEventProcessed).toHaveBeenCalledTimes(1);
    const [eventId, error] = markWebhookEventProcessed.mock.calls[0];
    expect(eventId).toBe("payment.captured:pay_S4Priya00000001");
    expect(error).toMatch(/^permanent: schema mismatch: payment\.captured/);
  });
});

describe("order.paid carries the payment entity (#1582 F-P0-01)", () => {
  it("forwards the pay_* id and the payment amount when Razorpay ships both entities", async () => {
    const paymentEntity = {
      id: "pay_OrderPaid000001",
      entity: "payment",
      amount: 118000,
      currency: "INR",
      status: "captured",
      order_id: "order_OrderPaid0001",
      invoice_id: null,
      international: false,
      method: "upi",
      amount_refunded: 0,
      refund_status: null,
      captured: true,
      description: null,
      card_id: null,
      bank: null,
      wallet: null,
      vpa: "buyer@upi",
      email: "buyer@example.com",
      contact: "+919999999999",
      notes: { type: "booking" },
      fee: null,
      tax: null,
      error_code: null,
      error_description: null,
      error_source: null,
      error_step: null,
      error_reason: null,
      created_at: 1_700_000_000,
    };
    const orderEntity = {
      id: "order_OrderPaid0001",
      entity: "order",
      amount: 118000,
      amount_paid: 118000,
      amount_due: 0,
      currency: "INR",
      receipt: null,
      offer_id: null,
      status: "paid",
      attempts: 1,
      notes: { type: "booking" },
      created_at: 1_700_000_000,
    };
    await processRazorpayWebhookEvent(
      {
        entity: "event",
        account_id: "acc_test",
        event: "order.paid",
        contains: ["payment", "order"],
        payload: {
          payment: { entity: paymentEntity },
          order: { entity: orderEntity },
        },
        created_at: 1_700_000_000,
      } as never,
      "order.paid",
      "order.paid:order_OrderPaid0001",
    );
    expect(handlePaymentSuccess).toHaveBeenCalledWith(
      "order_OrderPaid0001",
      { type: "booking" },
      118000,
      "pay_OrderPaid000001",
      // The signed event's own time is the capture time.
      {
        captureTime: {
          kind: "signed_event",
          at: new Date(1_700_000_000 * 1000),
        },
        currency: "INR",
        method: "upi",
      },
    );
  });

  it("forwards the payment's own currency, not the order's, so a non-INR capture is parked", async () => {
    await processRazorpayWebhookEvent(
      {
        entity: "event",
        account_id: "acc_test",
        event: "order.paid",
        contains: ["payment", "order"],
        payload: {
          payment: {
            entity: {
              id: "pay_OrderPaidUsd01",
              amount: 118000,
              currency: "USD",
              notes: {},
            },
          },
          order: {
            entity: {
              id: "order_OrderPaidUsd1",
              amount: 118000,
              currency: "INR",
              status: "paid",
              notes: {},
            },
          },
        },
        created_at: 1_700_000_000,
      } as never,
      "order.paid",
      "order.paid:order_OrderPaidUsd1",
    );
    expect(handlePaymentSuccess).toHaveBeenCalledWith(
      "order_OrderPaidUsd1",
      {},
      118000,
      "pay_OrderPaidUsd01",
      expect.objectContaining({ currency: "USD" }),
    );
  });
});

describe("refund events carry the refunded payment through to the handler", () => {
  const refundEnvelope = (payment: Record<string, unknown>) => ({
    event: "refund.processed",
    payload: {
      refund: {
        entity: {
          id: "rfnd_test_1",
          payment_id: "pay_test_1",
          amount: 5_000,
          currency: "INR",
          status: "processed",
        },
      },
      payment: {
        entity: { id: "pay_test_1", order_id: "order_test_1", ...payment },
      },
    },
  });

  it.each([
    [{ captured: false }, false],
    [{ captured: true }, true],
    [{}, undefined],
  ])(
    "passes the payment id and embedded captured flag %j",
    async (payment, captured) => {
      await processRazorpayWebhookEvent(
        refundEnvelope(payment) as never,
        "refund.processed",
        "refund.processed:rfnd_test_1",
      );

      expect(handleRefundCreated).toHaveBeenCalledWith(
        "rfnd_test_1",
        "order_test_1",
        5_000,
        "INR",
        "processed",
        "pay_test_1",
        {},
        captured,
      );
    },
  );
});

describe("refund and dispute events hand the handler the currency the gateway sent", async () => {
  const { handleDisputeCreated } =
    (await import("../../app/api/webhooks/utils")) as unknown as {
      handleDisputeCreated: Mock;
    };
  const refundEvent = (event: string, currency: unknown) => ({
    event,
    payload: {
      refund: {
        entity: {
          id: "rfnd_cur_1",
          payment_id: "pay_cur_1",
          amount: 5_000,
          currency,
          status: event === "refund.failed" ? "failed" : "processed",
        },
      },
      payment: { entity: { id: "pay_cur_1", order_id: "order_cur_1" } },
    },
  });

  it.each(["refund.processed"])(
    "%s with a blank currency reaches the handler blank, so the handler refuses it",
    async (event) => {
      await processRazorpayWebhookEvent(
        refundEvent(event, "") as never,
        event,
        `${event}:rfnd_cur_1`,
      );

      expect(handleRefundCreated.mock.calls[0][3]).toBe("");
    },
  );

  it("payment.dispute.created with a blank currency reaches the handler blank", async () => {
    await processRazorpayWebhookEvent(
      {
        event: "payment.dispute.created",
        payload: {
          dispute: {
            entity: {
              id: "disp_cur_1",
              payment_id: "pay_cur_1",
              amount: 5_000,
              currency: "",
              status: "open",
              reason_code: "fraud",
            },
          },
        },
      } as never,
      "payment.dispute.created",
      "payment.dispute.created:disp_cur_1",
    );

    expect(handleDisputeCreated.mock.calls[0][3]).toBe("");
  });

  it.each(["payment.dispute.lost", "payment.dispute.under_review"])(
    "%s hands the update its currency",
    async (event) => {
      await processRazorpayWebhookEvent(
        {
          event,
          payload: {
            dispute: {
              entity: {
                id: "disp_cur_2",
                status: "lost",
                currency: "USD",
                amount_deducted: 5_000,
              },
            },
          },
        } as never,
        event,
        `${event}:disp_cur_2`,
      );

      expect(handleDisputeUpdated.mock.calls[0][7]).toBe("USD");
    },
  );
});
