/**
 * @vitest-environment node
 */

/**
 * A conduct removal that support does not decide in 72 hours refunds the seat
 * for what it was not delivered, measured at the removal: a session that had
 * ended by then keeps its pay, a session under way or later is refunded, and
 * the sessions the class held afterwards were never the seat's.
 */

/** The marker the lapse stamps on the seat's payment, as `stampRefundOwed` writes it. */
import { beforeEach, describe, expect, it, vi } from "vitest";
const mockStamp = vi.hoisted(() =>
  vi.fn(async function (_args: {
    where: { id: string };
    data: { refundOwedKey: string; refundOwedPaise: number | null };
  }) {
    return { count: 1 };
  }),
);
const mockMessages: string[] = vi.hoisted(() => []);
const mockSeat = vi.hoisted(() => ({
  amount: 800_000,
  listPaise: 800_000,
  paymentIntent: "order_1",
  boughtAt: new Date(0),
  sessionsPurchased: 8 as number | null,
  removedAt: new Date(0),
  totalSessions: 8 as number | null,
  occurrences: [] as Record<string, unknown>[],
}));

const mockTx = vi.hoisted(() => ({
  $queryRaw: vi.fn(async () => [{ id: "case-1" }]),
  supportCase: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    findUniqueOrThrow: vi.fn(async function () {
      return {
        appointmentId: "appt-1",
        requesterUserId: "learner-1",
        createdAt: mockSeat.removedAt,
        statutoryDueAt: null,
      };
    }),
    update: vi.fn(async function () {
      return { messageSeq: 1 };
    }),
  },
  supportCaseEvent: {
    create: vi.fn(async function () {
      return {};
    }),
    // The order the removal ended, as its CREATED event records it.
    findFirst: vi.fn(async function () {
      return {
        fromValue: `removal-order:${mockSeat.paymentIntent}`,
      };
    }),
  },
  supportCaseMessage: {
    create: vi.fn(async (args: { data: { body: string } }) => {
      mockMessages.push(args.data.body);
      return {};
    }),
  },
  payment: {
    findFirst: vi.fn(async function () {
      return {
        id: "pay-1",
        amountPaise: mockSeat.amount,
        originalAmountPaise: mockSeat.listPaise,
        paymentIntent: mockSeat.paymentIntent,
        refundOwedKey: null,
        createdAt: mockSeat.boughtAt,
        refunds: [],
        disputes: [],
      };
    }),
    updateMany: (args: Parameters<typeof mockStamp>[0]) => mockStamp(args),
    // No owed refund on the payment for the seat's sessions.
    findMany: vi.fn(async () => [
      { id: "pay-1", refundOwedKey: null, refundOwedPaise: null },
    ]),
  },
  // The removed seat's row, read with every seat the share sizes.
  appointmentParticipant: {
    findMany: vi.fn(async () => [
      {
        appointmentId: "appt-1",
        userId: "learner-1",
        createdAt: mockSeat.boughtAt,
        holdStartedAt: null,
        sessionsPurchased: mockSeat.sessionsPurchased,
        // The last of the class's sessions, the ones a seat bought late was sold.
        sessionsSold: Array.from(
          { length: mockSeat.sessionsPurchased ?? 0 },
          (_, i) =>
            (mockSeat.totalSessions ?? 0) -
            (mockSeat.sessionsPurchased ?? 0) +
            i +
            1,
        ),
      },
    ]),
  },
  // No dispute on the payment.
  dispute: { findMany: vi.fn(async () => []) },
  appointment: {
    findMany: vi.fn(async () => [
      {
        id: "appt-1",
        class:
          mockSeat.totalSessions === null
            ? null
            : { classPlan: { totalSessions: mockSeat.totalSessions } },
      },
    ]),
  },
  appointmentOccurrence: {
    findMany: vi.fn(async () => mockSeat.occurrences),
  },
  refund: { findMany: vi.fn(async () => []) },
  // The owed-refund stamp cancels the unsent payouts that batched the payment's earnings; none here.
  expertEarnings: { findMany: vi.fn(async () => []) },
  organizationEarnings: { findMany: vi.fn(async () => []) },
  systemEvent: {
    create: vi.fn(async function (_args: { data: unknown }) {
      return {};
    }),
    // No held top-up on the payment for the seat's share to settle.
    findMany: vi.fn(async () => []),
  },
}));

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: vi.fn(async () => [{ id: "case-1" }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(mockTx)),
    // The drive after the commit clears the marker it refunded.
    payment: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
  },
  ALLOCATION_TX_MAX_WAIT_MS: 1000,
  ALLOCATION_TX_TIMEOUT_MS: 1000,
}));
// The refund door has its own suites; this one pins what the lapse stamps.
vi.mock("@/lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(async function (input: { amountPaise?: number }) {
    return {
      refundId: "rf-1",
      amountRefundedPaise: input.amountPaise ?? 0,
    };
  }),
}));
vi.mock("@/lib/payments/operations/refund", () => ({
  findDedupedRefund: vi.fn(async () => null),
  RefundGatewayError: class extends Error {},
  RefundValidationError: class extends Error {},
}));

import { sweepConductRemovalDeadlines } from "@/lib/support/conduct-removal-case";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIRST = new Date("2026-11-02T10:00:00.000Z");
/** When session `n` (1-based) of a daily class starts. */
const startOf = (n: number) => new Date(FIRST.getTime() + (n - 1) * DAY);

/** A daily, hour-long class of `sessions`, with each row's status as the lapse run reads it. */
function dailyClass(sessions: number, lapseAt: Date) {
  return Array.from({ length: sessions }, (_, i) => {
    const startsAt = startOf(i + 1);
    const endsAt = new Date(startsAt.getTime() + HOUR);
    return {
      appointmentId: "appt-1",
      ordinal: i + 1,
      startsAt,
      endsAt,
      completionStatus: endsAt <= lapseAt ? "COMPLETED" : "SCHEDULED",
      movedAt: null,
      hostCancelledAt: null,
      voidedAt: null,
      outcome: null,
    };
  });
}

/** Removes the seat at `removedAt` and runs the lapse 72 hours later. */
async function lapse(opts: {
  removedAt: Date;
  sessions?: number;
  seat?: Partial<typeof mockSeat>;
}) {
  const lapseAt = new Date(opts.removedAt.getTime() + 72 * HOUR);
  Object.assign(mockSeat, {
    amount: 800_000,
    listPaise: 800_000,
    paymentIntent: "order_1",
    boughtAt: new Date(FIRST.getTime() - 20 * DAY),
    sessionsPurchased: 8,
    totalSessions: 8,
    ...opts.seat,
    removedAt: opts.removedAt,
    occurrences: dailyClass(opts.sessions ?? 8, lapseAt),
  });
  await sweepConductRemovalDeadlines({ limit: 5, now: lapseAt, errors: [] });
  const stamped = mockStamp.mock.calls[0]?.[0];
  return stamped
    ? {
        paymentId: stamped.where.id,
        key: stamped.data.refundOwedKey,
        amountPaise: stamped.data.refundOwedPaise,
      }
    : null;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockMessages.length = 0;
});

describe("a lapsed conduct removal on a class of 8 sessions for ₹8,000", () => {
  it("removed after session 3: ₹5,000 back, though the class held three more sessions before the lapse", async () => {
    const marker = await lapse({
      removedAt: new Date(startOf(3).getTime() + 2 * HOUR),
    });

    expect(marker).toMatchObject({
      paymentId: "pay-1",
      amountPaise: 500_000,
      key: "conduct-removal:case-1:pay:pay-1",
    });
    expect(mockMessages).toEqual([
      expect.stringContaining("had not been delivered when you were removed"),
    ]);
  });

  it("removed while session 4 was under way: that session is not delivered, so still ₹5,000", async () => {
    const marker = await lapse({
      removedAt: new Date(startOf(4).getTime() + HOUR / 2),
    });

    expect(marker?.amountPaise).toBe(500_000);
  });

  it("removed before any session: the whole ₹8,000", async () => {
    const marker = await lapse({
      removedAt: new Date(FIRST.getTime() - 2 * DAY),
    });

    expect(marker?.amountPaise).toBe(800_000);
  });

  it("a late joiner who bought sessions 3 to 8 for ₹6,000, removed after session 4: ₹4,000", async () => {
    const marker = await lapse({
      removedAt: new Date(startOf(4).getTime() + 2 * HOUR),
      seat: {
        amount: 600_000,
        sessionsPurchased: 6,
        boughtAt: new Date(startOf(2).getTime() + 2 * HOUR),
      },
    });

    expect(marker?.amountPaise).toBe(400_000);
  });

  it("a class seat with no stored list is not sized by a guess: nothing is stamped", async () => {
    const marker = await lapse({
      removedAt: new Date(startOf(3).getTime() + 2 * HOUR),
      seat: { sessionsPurchased: null },
    });

    expect(marker).toBeNull();
  });
});

describe("a lapsed conduct removal on a credit-funded class seat", () => {
  const credits = { amount: 0, paymentIntent: "free_1" };

  it("removed before any session: the credit is restored whole", async () => {
    const marker = await lapse({
      removedAt: new Date(FIRST.getTime() - 2 * DAY),
      seat: credits,
    });

    expect(marker).toMatchObject({ paymentId: "pay-1", amountPaise: null });
  });

  it("removed after session 3: the credits rail cannot split, so a person returns the rest", async () => {
    const marker = await lapse({
      removedAt: new Date(startOf(3).getTime() + 2 * HOUR),
      seat: credits,
    });

    expect(marker).toBeNull();
    expect(mockTx.systemEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        correlationId: "partial-credit:pay-1",
      }),
    });
  });
});

describe("a lapsed conduct removal on a one-session webinar seat", () => {
  const webinar = {
    amount: 100_000,
    listPaise: 100_000,
    sessionsPurchased: null,
    totalSessions: null,
  };

  it("removed mid-webinar: refunded in full", async () => {
    const marker = await lapse({
      removedAt: new Date(FIRST.getTime() + HOUR / 2),
      sessions: 1,
      seat: webinar,
    });

    expect(marker?.amountPaise).toBe(100_000);
  });

  it("removed after the webinar ended: nothing is owed, and no refund is promised", async () => {
    const marker = await lapse({
      removedAt: new Date(FIRST.getTime() + 2 * HOUR),
      sessions: 1,
      seat: webinar,
    });

    expect(marker).toBeNull();
    expect(mockMessages).toEqual([]);
  });
});
