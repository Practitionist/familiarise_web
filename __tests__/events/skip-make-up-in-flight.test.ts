/**
 * @vitest-environment node
 */

/**
 * #1780 E-3b (QA #1821 case 10) — a refund that throws after its keyed row was
 * written answers that row as in flight, never a bare 500.
 */

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
const refundBookingPayment = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) => refundBookingPayment(...a),
}));
const findDedupedRefund = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/refund", () => {
  class RefundValidationError extends Error {}
  return {
    findDedupedRefund: (...a: unknown[]) => findDedupedRefund(...a),
    RefundValidationError,
    RefundKeyReusedError: class extends RefundValidationError {},
  };
});
vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn();
  return {
    recordSystemError,
    recordSystemErrorSafe: recordSystemError,
  };
});
const queueCreditSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/credit-session-item", () => ({
  queueCreditSessionTx: async (_tx: unknown, args: unknown) =>
    queueCreditSession(args),
}));
vi.mock("../../lib/novu/stage-bell", () => ({ stageBell: vi.fn() }));
vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  recomputeEarningsHold: vi.fn(),
}));
vi.mock("../../lib/booking/transitions", () => ({
  transitionOccurrenceCompletion: vi.fn(),
}));
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: (_id: string, fn: () => unknown) => fn(),
}));

const DAY = vi.hoisted(() => 86_400_000);
/** A case's make-up start, which the make-up read then honours, and what happens while the source read is answered. */
const mockMakeUp: { startsAt: Date | null; whileSourceIsRead: () => void } =
  vi.hoisted(() => ({
    startsAt: null,
    whileSourceIsRead: () => {},
  }));
/** The seat's paid order; a case may swap in a free or a credit-funded one. */
const CARD_ORDER = vi.hoisted(() => ({
  id: "pay-1",
  amountPaise: 40_000,
  originalAmountPaise: 40_000,
  createdAt: new Date(Date.now() - 30 * DAY),
  paymentIntent: "pay_rzp",
}));
const mockOrder = vi.hoisted(() => ({ current: CARD_ORDER }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (run: (tx: unknown) => unknown) => run({}),
    appointmentOccurrence: {
      findFirst: async (args: { where: { startsAt?: { gt: Date } } }) => {
        const session = {
          id: "occ-x",
          ordinal: 3,
          startsAt: new Date(Date.now() - DAY),
        };
        const after = args.where.startsAt?.gt;
        // Only the make-up read filters on a start.
        if (!after) {
          mockMakeUp.whileSourceIsRead();
          return session;
        }
        return !mockMakeUp.startsAt || mockMakeUp.startsAt > after
          ? session
          : null;
      },
      findMany: async () =>
        [1, 2, 3, 4].map((ordinal) => ({
          id: `occ-${ordinal}`,
          ordinal,
          startsAt: new Date(Date.now() + (ordinal - 3) * DAY),
          endsAt: new Date(Date.now() + (ordinal - 3) * DAY + 3_600_000),
          completionStatus: "SCHEDULED",
          movedAt: null,
          hostCancelledAt: null,
        })),
    },
    appointment: {
      findUnique: async () => ({ class: { classPlan: { totalSessions: 4 } } }),
    },
    appointmentParticipant: {
      findFirst: async () => ({
        createdAt: new Date(Date.now() - 30 * DAY),
        sessionsSold: [1, 2, 3, 4],
      }),
    },
    payment: {
      findFirst: async () => mockOrder.current,
      // No refund on the payment yet for any occurrence of the session.
      findUnique: async () => ({
        ...mockOrder.current,
        userId: "u-1",
        refundOwedKey: null,
        refunds: [],
      }),
    },
  },
}));

import { skipClassMakeUp } from "../../lib/booking/class-sessions";

const { recordSystemError } = await vi.hoisted(
  async () =>
    (await import("../../lib/enterprise/system-events")) as unknown as {
      recordSystemError: Mock;
    },
);
const skip = () =>
  skipClassMakeUp({
    appointmentId: "appt-1",
    sourceOccurrenceId: "occ-src",
    userId: "u-1",
  });

describe("a seat with no money in its session", () => {
  afterEach(() => {
    mockOrder.current = CARD_ORDER;
  });

  it("a free seat of a zero-priced class is told there is nothing to refund, and no payment error is recorded", async () => {
    mockOrder.current = {
      ...CARD_ORDER,
      amountPaise: 0,
      originalAmountPaise: 0,
      paymentIntent: "free_seat",
    };
    await expect(skip()).rejects.toMatchObject({
      code: "MAKEUP_NOT_SKIPPABLE",
      httpStatus: 409,
      message:
        "This seat was free, so there is nothing to refund for this session.",
    });
    expect(recordSystemError).not.toHaveBeenCalled();
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });

  it("a seat paid in referral credit keeps its path: no refund row, and a person is told", async () => {
    mockOrder.current = {
      ...CARD_ORDER,
      amountPaise: 0,
      originalAmountPaise: 40_000,
      paymentIntent: "free_credit",
    };
    await expect(skip()).resolves.toEqual({
      refundId: null,
      amountRefundedPaise: 0,
      rail: "CREDITS",
    });
    expect(queueCreditSession).toHaveBeenCalledWith(
      expect.objectContaining({ occurrenceId: "occ-src", ordinal: 3 }),
    );
    expect(recordSystemError).not.toHaveBeenCalled();
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });
});

it("answers the keyed refund as PENDING when the refund throws after reserving it", async () => {
  refundBookingPayment.mockRejectedValue(new Error("gateway timeout"));
  findDedupedRefund.mockResolvedValue({
    refundId: "rf-1",
    amountRefundedPaise: 10_000,
    status: "PENDING",
  });
  await expect(
    skipClassMakeUp({
      appointmentId: "appt-1",
      sourceOccurrenceId: "occ-src",
      userId: "u-1",
    }),
  ).resolves.toEqual({
    refundId: "rf-1",
    amountRefundedPaise: 10_000,
    rail: "GATEWAY",
    status: "PENDING",
  });
  expect(findDedupedRefund).toHaveBeenCalledWith("occ:occ-src:pay:pay-1", {
    paymentId: "pay-1",
    amountPaise: 10_000,
  });
});

it("refuses the skip when an operator's other-amount refund already holds the session key", async () => {
  const { RefundKeyReusedError } =
    (await import("../../lib/payments/operations/refund")) as unknown as {
      RefundKeyReusedError: new () => Error;
    };
  refundBookingPayment.mockRejectedValue(new RefundKeyReusedError());
  // The operator's ₹50 session refund under the same occurrence key.
  findDedupedRefund.mockResolvedValue({
    refundId: "rf-ops",
    amountRefundedPaise: 5_000,
    status: "SUCCEEDED",
  });

  await expect(
    skipClassMakeUp({
      appointmentId: "appt-1",
      sourceOccurrenceId: "occ-src",
      userId: "u-1",
    }),
  ).rejects.toMatchObject({ code: "MAKEUP_NOT_SKIPPABLE" });
  expect(findDedupedRefund).not.toHaveBeenCalled();
});

it("refuses a skip whose read of the missed session outlasts the make-up's start: the start is judged after the reads, not before them", async () => {
  const lockTaken = new Date("2026-12-01T09:59:59.750Z");
  vi.useFakeTimers({ now: lockTaken });
  try {
    refundBookingPayment.mockReset();
    mockMakeUp.startsAt = new Date("2026-12-01T10:00:00.000Z");
    // The source read takes 450 ms, so it answers after the make-up began.
    mockMakeUp.whileSourceIsRead = () =>
      vi.setSystemTime(new Date("2026-12-01T10:00:00.200Z"));

    await expect(
      skipClassMakeUp({
        appointmentId: "appt-1",
        sourceOccurrenceId: "occ-src",
        userId: "u-1",
      }),
    ).rejects.toMatchObject({ code: "MAKEUP_NOT_SKIPPABLE" });
    expect(refundBookingPayment).not.toHaveBeenCalled();
  } finally {
    mockMakeUp.startsAt = null;
    mockMakeUp.whileSourceIsRead = () => {};
    vi.useRealTimers();
  }
});
