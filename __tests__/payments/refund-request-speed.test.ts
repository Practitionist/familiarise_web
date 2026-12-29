/**
 * @vitest-environment node
 *
 * The refund requests the wallet and parked-capture doors send, read off the HTTP body: every one asks for normal
 * speed, and a parked attempt's body is the same bytes on every send under its key.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
process.env.RAZORPAY_KEY_ID = "rzp_test_speed";
process.env.RAZORPAY_SECRET = "rzp_test_speed_secret";

const rzp = vi.hoisted(() => ({ fetchMultipleRefund: vi.fn() }));
vi.mock("razorpay", () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      payments: {
        fetchMultipleRefund: (...a: unknown[]) => rzp.fetchMultipleRefund(...a),
      },
      orders: {},
    };
  }),
}));
// No Redis in this suite: the SDK circuit breaker falls back to a pass-through.
vi.mock("@/lib/redis", () => ({ createCircuitBreaker: undefined }));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const db = vi.hoisted(() => ({
  walletTopUp: { findMany: vi.fn() },
  billingAccount: { findUniqueOrThrow: vi.fn() },
  ledgerEntry: { groupBy: vi.fn() },
  // No open dispute holds anything in the wallet.
  dispute: { findMany: vi.fn(async () => []) },
  $transaction: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { createRazorpayRefund } from "@/lib/payments/core/razorpay";
import { parkedRefundRequest } from "@/lib/payments/operations/parked-capture-refund";
import {
  refundRemainingWalletBalance,
  returnLateCapture,
} from "@/lib/payments/operations/wallet-refund";

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

const sent = () =>
  fetchMock.mock.calls.map(([url, init]) => {
    const { body, headers } = init as {
      body: string;
      headers: Record<string, string>;
    };
    return { url, key: headers["X-Refund-Idempotency"], body };
  });

/** A top-up as `refundRemainingWalletBalance` selects it and `confirmTopUp` hands it over. */
const topUp = {
  id: "topup_speed_1",
  billingAccountId: "ba_speed_1",
  amountPaise: 150_000,
  clientIdempotencyKey: "we_TopUpSpeed01",
  gatewayPaymentId: "pay_TopUpSpeed01",
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      id: "rfnd_speed_1",
      amount: 150_000,
      currency: "inr",
      status: "pending",
      notes: {},
    }),
  });
  rzp.fetchMultipleRefund.mockResolvedValue({ items: [] });
  db.walletTopUp.findMany.mockResolvedValue([{ ...topUp, disputes: [] }]);
  db.billingAccount.findUniqueOrThrow.mockResolvedValue({
    walletBalancePaise: 150_000,
    ownerOrgId: "org_speed_1",
  });
  db.ledgerEntry.groupBy.mockResolvedValue([]);
  db.$transaction.mockImplementation((fn: (tx: typeof db) => unknown) =>
    fn(db),
  );
});

describe("a wallet top-up refund asks the gateway for normal speed", () => {
  it.each([
    [
      "the late top-up capture refund",
      () => returnLateCapture(topUp, "Late top-up capture: wallet closed"),
    ],
    [
      "the refund-remaining door",
      () =>
        refundRemainingWalletBalance({
          billingAccountId: topUp.billingAccountId,
          reason: "organisation closed",
        }),
    ],
  ])("%s", async (_door, run) => {
    await run();

    const [request] = sent();
    expect(sent()).toHaveLength(1);
    expect(request.url).toBe(
      "https://api.razorpay.com/v1/payments/pay_TopUpSpeed01/refund",
    );
    expect(request.key).toBe("wallet-refund_topup_speed_1");
    expect(JSON.parse(request.body)).toMatchObject({
      amount: 150_000,
      speed: "normal",
    });
  });
});

it("a parked capture's reserved attempt sends the same bytes it sent before speed moved into the builder", async () => {
  const request = parkedRefundRequest("pay_ParkedSpeed01", {
    attempt: 2,
    initiatorOpsActionId: "ops_action_speed_1",
    amountMinor: 50_000,
  });

  await createRazorpayRefund(request);

  // Razorpay refuses a changed body under a key it has seen, so a resend of an attempt reserved earlier must match.
  expect(sent()).toEqual([
    {
      url: "https://api.razorpay.com/v1/payments/pay_ParkedSpeed01/refund",
      key: "parked-pay_ParkedSpeed01-2",
      body: '{"amount":50000,"receipt":"parked_pay_ParkedSpeed01_2","speed":"normal","notes":{"reason":"parked capture refunded to source","parked_capture_ops_action":"ops_action_speed_1","parked_capture_attempt":"2"}}',
    },
  ]);
});
