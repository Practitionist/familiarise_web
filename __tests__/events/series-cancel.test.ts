/**
 * @vitest-environment node
 */

/**
 * A whole-event cancel stamps each seat's refund keyed per seat and owns every
 * seat's marker or commits nothing; a class seat's share is pinned on real rows
 * in __tests__/db/booking/event-release-doors.db.test.ts.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const KEY = vi.hoisted(() => "event-cancel:web-1:pay:pay-a");
const mockRefundBookingPayment = vi.hoisted(() =>
  vi.fn(async function (input: { amountPaise?: number }) {
    return {
      refundId: "rf",
      amountRefundedPaise: input.amountPaise ?? 80_000,
      rail: "GATEWAY",
    };
  }),
);
const mockExecuteRaw = vi.hoisted(() => vi.fn(async () => 1));
/** The marker the seat's payment carries when the stamp's ownership check reads it. */
const held = vi.hoisted(() => ({ key: null as string | null, attempts: 0 }));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) =>
    mockRefundBookingPayment(...(a as [never])),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  findDedupedRefund: vi.fn(async () => null),
  RefundGatewayError: class extends Error {},
  RefundValidationError: class extends Error {},
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    payment: {
      // The plan read, then the marker read once the seat is stamped.
      findMany: vi.fn(async (args: { where: { refundOwedKey?: unknown } }) =>
        args.where.refundOwedKey
          ? [
              {
                id: "pay-a",
                refundOwedKey: KEY,
                refundOwedPaise: 80_000,
                refundOwedReason: "host cancelled",
                refundOwedAttempts: 0,
              },
            ]
          : [
              {
                id: "pay-a",
                amountPaise: 80_000,
                paymentIntent: "order_a",
                refunds: [],
                disputes: [],
                refundOwedKey: held.key,
              },
            ],
      ),
      findUnique: vi.fn(async function () {
        return {
          refundOwedKey: held.key,
          refundOwedAttempts: held.attempts,
          disputes: [],
        };
      }),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    // No dispute on these payments is live or waits for its figure.
    dispute: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
    },
    // The owed-refund stamp cancels the unsent payouts that batched the payment's earnings; none here.
    expertEarnings: { findMany: vi.fn(async () => []) },
    organizationEarnings: { findMany: vi.fn(async () => []) },
    appointmentParticipant: {
      findMany: vi.fn(async () => [{ userId: "u-a", paymentId: "pay-a" }]),
    },
    $executeRaw: (...a: unknown[]) => mockExecuteRaw(...(a as [])),
    $transaction: (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { __esModule: true, default: db };
});

import prisma from "@/lib/prisma";
import {
  refundWholeEventPayments,
  stampWholeEventRefundsOwed,
} from "@/lib/payments/operations/event-refunds";

it("stamps a webinar seat its balance, keyed on the event and payment, then drives it under that key", async () => {
  await refundWholeEventPayments("webinar", "web-1", "host cancelled", null, {
    releasedAt: new Date(),
  });
  const stamp = mockExecuteRaw.mock.calls[0] as unknown as [
    { values: unknown[] },
  ];
  expect(stamp[0].values.slice(0, 3)).toEqual([["pay-a"], [KEY], [80_000]]);
  expect(mockRefundBookingPayment).toHaveBeenCalledWith(
    expect.objectContaining({
      paymentId: "pay-a",
      amountPaise: 80_000,
      dedupeKey: KEY,
    }),
  );
});

describe("a whole-event cancel owns every seat's refund marker or commits nothing", () => {
  const stamp = () =>
    prisma.$transaction((tx) =>
      stampWholeEventRefundsOwed(tx, {
        kind: "webinar",
        eventId: "web-1",
        reason: "host cancelled",
        releasedAt: new Date(),
      }),
    );

  beforeEach(() => {
    held.key = null;
    held.attempts = 0;
    mockExecuteRaw.mockClear();
    mockRefundBookingPayment.mockClear();
  });

  it("refuses with REFUND_IN_PROGRESS when another door's retrying marker holds a seat", async () => {
    mockExecuteRaw.mockResolvedValueOnce(0);
    held.key = "occ:occ-2:pay:pay-a";
    await expect(stamp()).rejects.toMatchObject({
      code: "REFUND_IN_PROGRESS",
      httpStatus: 409,
      userMessage: expect.stringMatching(/webinar couldn't be cancelled yet/),
    });
  });

  it("refuses with REFUND_NEEDS_SUPPORT when that marker spent its attempts", async () => {
    mockExecuteRaw.mockResolvedValueOnce(0);
    held.key = "occ:occ-2:pay:pay-a";
    held.attempts = 3;
    await expect(stamp()).rejects.toMatchObject({
      code: "REFUND_NEEDS_SUPPORT",
      httpStatus: 409,
    });
  });

  it("refuses when the stamp matched nothing and no marker is there to own", async () => {
    mockExecuteRaw.mockResolvedValueOnce(0);
    await expect(stamp()).rejects.toMatchObject({ code: "REFUND_IN_PROGRESS" });
  });

  it("owns a replay of its own key", async () => {
    mockExecuteRaw.mockResolvedValueOnce(0);
    held.key = KEY;
    const plans = await stamp();
    expect(plans.get("pay-a")).toMatchObject({
      kind: "owe",
      marker: { key: KEY, amountPaise: 80_000 },
    });
  });

  it("drives only its own markers after the commit", async () => {
    await refundWholeEventPayments("webinar", "web-1", "host cancelled", null, {
      releasedAt: new Date(),
    });
    const db = (await import("../../lib/prisma")).default as unknown as {
      payment: { findMany: Mock };
    };
    const markerRead = db.payment.findMany.mock.calls.find(
      ([args]) => args.where.refundOwedKey,
    );
    expect(markerRead?.[0].where.refundOwedKey).toEqual({ in: [KEY] });
  });
});
