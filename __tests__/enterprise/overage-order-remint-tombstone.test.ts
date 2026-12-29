/**
 * @vitest-environment node
 */

// Re-minting a member overage order moves the replaced order to a tombstone in the CAS transaction.

import { beforeEach, expect, it, vi } from "vitest";
const tx = vi.hoisted(() => ({
  payment: { updateMany: vi.fn() },
  paymentLeg: { create: vi.fn() },
}));
const mockPrisma = vi.hoisted(() => ({
  overageEvent: { findUnique: vi.fn() },
  payment: { findUnique: vi.fn() },
  $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return { session: { user: { id: "u1" } } };
  }),
}));
/** The gateway's client; null skips the check of the stored order. */
const gatewayClient = vi.hoisted(() => ({ current: null as object | null }));
const fetchWithin = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay", () => ({
  createRazorpayOrder: vi.fn(async function () {
    return {
      id: "order_new",
      amount: 129_500,
      currency: "INR",
    };
  }),
  getRazorpayClient: () => gatewayClient.current,
  withRazorpaySdkTimeout: (...a: unknown[]) => fetchWithin(...a),
}));
vi.mock("../../lib/payments/billing/overage-transitions", () => ({
  transitionOverage: vi.fn(async () => 0),
}));
vi.mock("../../lib/payments/billing/overage-base-carve", () => ({
  recarveOverageBase: vi.fn(),
}));
const mockTombstone = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/prior-intent-tombstone", () => ({
  tombstonePriorIntent: (...a: unknown[]) => mockTombstone(...a),
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/overage/[overageEventId]/order/route";
import { createRazorpayOrder } from "@/lib/payments/core/razorpay";
import {
  expectOrderTimeoutAnswer,
  orderTimedOut,
} from "../fixtures/order-timeout";

const sidePayment = {
  id: "side1",
  userId: "u1",
  currency: "INR",
  paymentStatus: "FAILED",
  paymentIntent: "order_old",
  gatewayPaymentId: "pay_old",
  amountPaise: 129_500,
  originalAmountPaise: 125_000,
  taxAmountPaise: 4_500,
  paymentGateway: "RAZORPAY",
};

const call = () =>
  POST(new NextRequest("http://x/api/overage/ev1/order", { method: "POST" }), {
    params: Promise.resolve({ overageEventId: "ev1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.overageEvent.findUnique.mockResolvedValue({
    id: "ev1",
    overageBehavior: "CHARGE_MEMBER",
    chargeStatus: "FAILED",
    marginalPaise: 129_500,
    currency: "INR",
    payment: sidePayment,
  });
});

it("re-points by CAS on the prior intent and tombstones the replaced order", async () => {
  tx.payment.updateMany.mockResolvedValue({ count: 1 });

  const res = await call();

  expect(res.status).toBe(200);
  expect(tx.payment.updateMany).toHaveBeenCalledWith({
    where: {
      id: "side1",
      paymentIntent: "order_old",
      gatewayPaymentId: "pay_old",
      paymentStatus: { not: "SUCCEEDED" },
    },
    data: {
      paymentIntent: "order_new",
      paymentStatus: "PENDING",
      gatewayPaymentId: null,
    },
  });
  expect(mockTombstone).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      id: "side1",
      paymentIntent: "order_old",
      gatewayPaymentId: "pay_old",
    }),
    "overage charge re-minted",
  );
  expect(tx.paymentLeg.create).toHaveBeenCalledWith({
    data: {
      paymentId: "side1",
      source: "CARD",
      amountPaise: 129_500,
      sourceRef: "order_new",
    },
  });
});

it("a gateway that does not answer leaves the charge as it was, and says to try again", async () => {
  vi.mocked(createRazorpayOrder).mockRejectedValueOnce(orderTimedOut());

  await expectOrderTimeoutAnswer(await call());
  expect(tx.payment.updateMany).not.toHaveBeenCalled();
  expect(mockTombstone).not.toHaveBeenCalled();
});

it("the check of the stored order waits no longer than an order does", async () => {
  gatewayClient.current = {};
  fetchWithin.mockRejectedValueOnce(orderTimedOut());

  const res = await call();
  gatewayClient.current = null;

  expect(fetchWithin).toHaveBeenCalledWith(
    "orders.fetch",
    expect.any(Function),
    6_000,
  );
  expect(res.status).toBe(503);
  expect((await res.json()).code).toBe("GATEWAY_CHECK_UNAVAILABLE");
});

it("first mint over the overage placeholder intent writes no tombstone and no leg", async () => {
  mockPrisma.overageEvent.findUnique.mockResolvedValue({
    id: "ev1",
    overageBehavior: "CHARGE_MEMBER",
    chargeStatus: "PENDING",
    marginalPaise: 129_500,
    currency: "INR",
    payment: {
      ...sidePayment,
      paymentStatus: "PENDING",
      paymentIntent: "overage:ev1",
      gatewayPaymentId: null,
    },
  });
  tx.payment.updateMany.mockResolvedValue({ count: 1 });

  const res = await call();

  expect(res.status).toBe(200);
  expect(tx.payment.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        paymentIntent: "overage:ev1",
        gatewayPaymentId: null,
      }),
    }),
  );
  expect(mockTombstone).not.toHaveBeenCalled();
  expect(tx.paymentLeg.create).not.toHaveBeenCalled();
});

it.each([
  ["PENDING", "OVERAGE_ORDER_RACED"],
  ["SUCCEEDED", undefined],
])(
  "writes no tombstone when the CAS loses to a %s row",
  async (status, code) => {
    tx.payment.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.payment.findUnique.mockResolvedValue({ paymentStatus: status });

    const res = await call();

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(code);
    expect(mockTombstone).not.toHaveBeenCalled();
    expect(tx.paymentLeg.create).not.toHaveBeenCalled();
  },
);
