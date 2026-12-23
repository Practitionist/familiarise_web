/**
 * @vitest-environment node
 */

/**
 * A discount-code use is given back only when a PENDING payment ends unpaid,
 * on the door that won the PENDING → terminal CAS; a capture that won keeps it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn(async () => 0),
}));
vi.mock("@/lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: vi.fn(async () => undefined),
}));
vi.mock("@/scripts/payments/cleanup-abandoned-payments", () => ({
  cancelPaymentIntent: vi.fn(),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("@/lib/booking/backup-interest", () => ({
  stageNoticesForAppointmentHolds: vi.fn(async () => null),
  flushBackupInterestNotices: vi.fn(),
}));
vi.mock("@/lib/booking/transitions", () => ({
  transitionOccurrenceCompletion: vi.fn(),
}));
vi.mock("@/lib/booking/participants", () => ({
  transitionParticipant: vi.fn(),
}));
vi.mock("@/lib/booking/reschedule-decline", () => ({
  declineOpenReschedules: vi.fn(),
}));
const mockTxRef: { tx: unknown } = vi.hoisted(() => ({ tx: null }));
const mockTransaction = vi.hoisted(() =>
  vi.fn((fn: (tx: unknown) => unknown, _options?: unknown) => fn(mockTxRef.tx)),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: unknown) => unknown, options?: unknown) =>
      mockTransaction(fn, options),
  },
}));

import {
  cancelGatewayOrders,
  expirePendingPaymentsInTx,
} from "@/lib/booking/pending-payment-expiry";
import { cancelPaymentIntent } from "@/scripts/payments/cleanup-abandoned-payments";
import { releaseDeclinedRequestHold } from "@/lib/booking/request-route-guards";
import { returnDiscountUse } from "@/lib/payments/checkout/discount-use";
import {
  releaseSupersededHolds,
  SUPERSEDED_HOLD_NOTE,
} from "@/lib/payments/checkout/order-reuse";
import { reverseBookingUtilization } from "@/lib/api/organizations/program-helpers";
import type { Tx } from "@/lib/prisma";

function fakeTx(opts: { casWins: boolean; discountCodeId: string | null }) {
  const discountUpdates: unknown[] = [];
  const tx = {
    payment: {
      findMany: vi.fn(async () => [
        {
          id: "pay-1",
          paymentIntent: "order_1",
          paymentGateway: "RAZORPAY",
          isMockPayment: false,
        },
      ]),
      updateMany: vi.fn(async function () {
        return { count: opts.casWins ? 1 : 0 };
      }),
      findUnique: vi.fn(async function () {
        return {
          discountCodeId: opts.discountCodeId,
        };
      }),
      updateManyAndReturn: vi.fn(async () =>
        opts.casWins ? [{ id: "pay-1", appointmentId: null }] : [],
      ),
    },
    appointment: {
      findFirst: vi.fn(async function () {
        return { id: "appt-1" };
      }),
    },
    discountCode: {
      updateMany: vi.fn(async (args: unknown) => {
        discountUpdates.push(args);
        return { count: 1 };
      }),
    },
  };
  return { tx: tx as unknown as Tx, discountUpdates };
}

describe("discount use on an unpaid end", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the use when this door expires the PENDING payment", async () => {
    const { tx, discountUpdates } = fakeTx({
      casWins: true,
      discountCodeId: "dc-1",
    });
    await expirePendingPaymentsInTx(tx, {
      appointmentId: "appt-1",
      reason: "booking cancelled before payment",
    });
    expect(discountUpdates).toEqual([
      {
        where: { id: "dc-1", currentUses: { gt: 0 } },
        data: { currentUses: { decrement: 1 } },
      },
    ]);
  });

  it("keeps the use when a capture won the race", async () => {
    const { tx, discountUpdates } = fakeTx({
      casWins: false,
      discountCodeId: "dc-1",
    });
    await expirePendingPaymentsInTx(tx, {
      appointmentId: "appt-1",
      reason: "booking cancelled before payment",
    });
    expect(discountUpdates).toEqual([]);
  });

  it("returns the use when a consultant declines a request whose hold lapsed", async () => {
    const { tx, discountUpdates } = fakeTx({
      casWins: true,
      discountCodeId: "dc-1",
    });
    await releaseDeclinedRequestHold(tx, { consultationId: "c-1" });
    expect(discountUpdates).toHaveLength(1);
    expect(reverseBookingUtilization).toHaveBeenCalledWith(tx, {
      paymentId: "pay-1",
      reason: "Request declined by consultant",
    });
  });

  it("gives back the org engagement when a newer checkout supersedes the order", async () => {
    const { tx } = fakeTx({ casWins: true, discountCodeId: null });
    mockTxRef.tx = tx;
    await releaseSupersededHolds({ paymentIds: ["pay-1"], userId: "u-1" });
    expect(mockTransaction.mock.calls[0][1]).toEqual({
      maxWait: 2_000,
      timeout: 8_000,
    });
    expect(reverseBookingUtilization).toHaveBeenCalledWith(tx, {
      paymentId: "pay-1",
      reason: SUPERSEDED_HOLD_NOTE,
    });
  });

  it("touches no code when the checkout used none", async () => {
    const { tx, discountUpdates } = fakeTx({
      casWins: true,
      discountCodeId: null,
    });
    await returnDiscountUse(tx, "pay-1");
    expect(discountUpdates).toEqual([]);
  });
});

it("post-commit gateway cancels stop starting once the caller is out of time", async () => {
  vi.clearAllMocks();
  const orders = ["order_1", "order_2", "order_3"].map((paymentIntent) => ({
    paymentIntent,
    gateway: "RAZORPAY" as const,
  }));
  // Out of time once the first cancel has gone out.
  const outOfTime = () =>
    vi.mocked(cancelPaymentIntent, { deep: true }).mock.calls.length > 0;

  await cancelGatewayOrders(
    orders,
    { op: "cancel.gateway-cancel", appointmentId: "appt-1" },
    outOfTime,
  );

  expect(cancelPaymentIntent).toHaveBeenCalledTimes(1);
  expect(cancelPaymentIntent).toHaveBeenCalledWith("order_1", "RAZORPAY");
});
