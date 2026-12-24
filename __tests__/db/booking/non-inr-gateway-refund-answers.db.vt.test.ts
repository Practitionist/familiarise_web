/**
 * A refund Razorpay answers for in a currency other than its capture's moves
 * no row, on real Postgres with only Razorpay's client faked: the reconcile
 * job's poll of a stored refund and its reservation match both leave the
 * refund pending and uncascaded.
 */
import { afterAll, beforeEach, expect, it, vi } from "vitest";
process.env.RAZORPAY_KEY_ID = "rzp_test_dbtier";
process.env.RAZORPAY_SECRET = "dbtier-secret";

const mockSdk = vi.hoisted(() => ({
  refundsFetch: vi.fn(),
  paymentRefunds: vi.fn(),
}));
vi.mock("razorpay", () => ({
  __esModule: true,
  default: vi.fn().mockImplementation(function () {
    return {
      refunds: { fetch: (...a: unknown[]) => mockSdk.refundsFetch(...a) },
      payments: {
        fetchMultipleRefund: (...a: unknown[]) => mockSdk.paymentRefunds(...a),
      },
    };
  }),
}));

import { seedCapturedConsultation } from "./harness-discovery.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS } from "./harness";
import { quietRefundDiscovery } from "../../fixtures/quiet-discovery.vt";

vi.mock("../../../lib/payments/discovery/refund-discovery", () => ({
  discoverGatewayRefunds: async () => quietRefundDiscovery(),
}));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks.vt")>(
      "../../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

import { reconcilePendingRefunds } from "../../../scripts/refunds/reconcile-pending-refunds";

/** The refunds this suite left PENDING; the reconcile job polls PENDING rows database-wide. */
const created: string[] = [];

/** A ₹10 refund of a captured ₹500 consultation, pending for two hours under `refundId`. */
async function pendingRefund(refundId: string) {
  const { payment } = await seedCapturedConsultation();
  const refund = await prisma.refund.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(1_000),
      status: "PENDING",
      refundId,
      paymentGateway: "RAZORPAY",
      createdAt: new Date(Date.now() - 2 * HOUR_MS),
    },
  });
  created.push(refund.id);
  return refund;
}

// CANCELLED, not FAILED: no sweep reads a cancelled refund, so no later suite's run meets these rows.
afterAll(async () => {
  await prisma.refund.updateMany({
    where: { id: { in: created }, status: "PENDING" },
    data: { status: "CANCELLED" },
  });
});

const stateOf = (id: string) =>
  prisma.refund.findUniqueOrThrow({
    where: { id },
    select: { refundId: true, status: true, cascadedAt: true },
  });

beforeEach(async () => {
  vi.clearAllMocks();
  // Other suites' pending refunds leave the run's oldest-first cohort.
  await prisma.refund.updateMany({
    where: { status: "PENDING" },
    data: { lastReconciledAt: new Date() },
  });
});

it.each(["USD", ""])(
  "a stored refund the gateway reports processed in %j stays pending",
  async (currency) => {
    const refund = await pendingRefund(`rfnd_dbtier_${randomUUID()}`);
    mockSdk.refundsFetch.mockImplementation(async function (id: string) {
      return {
        id,
        amount: 1_000,
        currency,
        status: "processed",
        notes: {},
      };
    });

    const run = await reconcilePendingRefunds({ limit: 1 });

    expect(mockSdk.refundsFetch).toHaveBeenCalledWith(refund.refundId);
    expect(await stateOf(refund.id)).toEqual({
      refundId: refund.refundId,
      status: "PENDING",
      cascadedAt: null,
    });
    expect(run.errors).toEqual([
      expect.stringContaining("Unsupported currency code from gateway"),
    ]);
  },
);

it("a reservation is not bound to the gateway refund naming it in USD", async () => {
  const reservation = await pendingRefund(`pending_${randomUUID()}`);
  mockSdk.paymentRefunds.mockResolvedValue({
    count: 1,
    items: [
      {
        id: `rfnd_dbtier_${randomUUID()}`,
        amount: 1_000,
        currency: "USD",
        status: "processed",
        notes: { reservationId: reservation.id },
      },
    ],
  });

  const run = await reconcilePendingRefunds({ limit: 1 });

  expect(mockSdk.paymentRefunds).toHaveBeenCalled();
  expect(await stateOf(reservation.id)).toEqual({
    refundId: reservation.refundId,
    status: "PENDING",
    cascadedAt: null,
  });
  expect(run.errors).toEqual([
    expect.stringContaining("Unsupported currency code from gateway: USD"),
  ]);
});
