/**
 * @vitest-environment node
 */

/**
 * An approval or trial pay-link order records the buyer's GST state before it
 * is paid: a domestic PENDING order with none must declare one, by CAS.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: { id: "user-1" } };
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  cancelPendingLimiter: {},
}));
vi.mock("../../lib/payments/operations/cancel-pending", () => ({
  cancelPendingCheckout: vi.fn(),
}));
vi.mock("../../lib/booking/approve-request", () => ({
  mintApprovalPaymentAfterCommit: vi.fn(),
}));
vi.mock("../../lib/trials/pay-link", () => ({
  remintTrialPayLink: vi.fn(),
}));

const paymentUpdateMany = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 1 };
  }),
);
const profileUpdateMany = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 1 };
  }),
);
const txFindPayment = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findUnique: vi.fn() },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        payment: { updateMany: paymentUpdateMany, findUnique: txFindPayment },
        learnerProfile: { updateMany: profileUpdateMany },
      }),
    ),
  },
}));

import { NextRequest } from "next/server";

import prisma from "../../lib/prisma";
import { PATCH } from "../../app/api/checkout/pending/[paymentId]/route";

const findPayment = prisma.payment.findUnique as Mock;

function pendingOrder(extra: Record<string, unknown> = {}) {
  return {
    userId: "user-1",
    deletedAt: null,
    paymentStatus: "PENDING",
    consumerStateCode: null,
    user: { learnerProfile: { billingStateCode: null } },
    ...extra,
  };
}

function patch(body: unknown) {
  return PATCH(
    new NextRequest("http://localhost/api/checkout/pending/pay-1", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ paymentId: "pay-1" }) },
  );
}

beforeEach(() => vi.clearAllMocks());

describe("PATCH /api/checkout/pending/[paymentId] (buyer state)", () => {
  it("refuses a domestic order with no state when none is sent", async () => {
    findPayment.mockResolvedValueOnce(pendingOrder());

    const res = await patch({});

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.stringMatching(/billing state/i),
      field: "consumerStateCode",
    });
    expect(paymentUpdateMany).not.toHaveBeenCalled();
  });

  it("writes the state by CAS on a stateless PENDING row and saves it to the profile", async () => {
    findPayment.mockResolvedValueOnce(pendingOrder());

    const res = await patch({ consumerStateCode: "29" });

    expect(res.status).toBe(200);
    expect(paymentUpdateMany).toHaveBeenCalledWith({
      where: { id: "pay-1", paymentStatus: "PENDING", consumerStateCode: null },
      data: { consumerStateCode: "29" },
    });
    expect(profileUpdateMany).toHaveBeenCalledWith({
      where: { userId: "user-1" },
      data: { billingStateCode: "29" },
    });
  });

  it.each([
    ["was cancelled", { paymentStatus: "CANCELLED", consumerStateCode: null }],
    [
      "was paid with no state",
      { paymentStatus: "SUCCEEDED", consumerStateCode: null },
    ],
  ])(
    "refuses with 409 when the CAS loses because the order %s",
    async (_label, now) => {
      findPayment.mockResolvedValueOnce(pendingOrder());
      paymentUpdateMany.mockResolvedValueOnce({ count: 0 });
      txFindPayment.mockResolvedValueOnce(now);

      const res = await patch({ consumerStateCode: "29" });

      expect(res.status).toBe(409);
      expect(profileUpdateMany).not.toHaveBeenCalled();
    },
  );

  it("accepts a lost CAS when a concurrent call already recorded a state on the open order", async () => {
    findPayment.mockResolvedValueOnce(pendingOrder());
    paymentUpdateMany.mockResolvedValueOnce({ count: 0 });
    txFindPayment.mockResolvedValueOnce({
      paymentStatus: "PENDING",
      consumerStateCode: "29",
    });

    const res = await patch({ consumerStateCode: "29" });

    expect(res.status).toBe(200);
    expect(profileUpdateMany).not.toHaveBeenCalled();
  });

  it.each([["a row that already has a state", { consumerStateCode: "29" }]])(
    "does not ask or write for %s",
    async (_label, extra) => {
      findPayment.mockResolvedValueOnce(pendingOrder(extra));

      const res = await patch({});

      expect(res.status).toBe(200);
      expect(paymentUpdateMany).not.toHaveBeenCalled();
      expect(profileUpdateMany).not.toHaveBeenCalled();
    },
  );
});
