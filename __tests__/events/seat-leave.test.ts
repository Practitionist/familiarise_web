/**
 * @vitest-environment node
 */

/**
 * #1780 D-3 — a seat leave is refused inside the host's refund window (the
 * transaction rolls back before the seat is released) and refunded in full
 * outside it; a session the host moved after the purchase waives the window
 * (decision 6); an organiser removal is untouched.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const refundSeat = vi.hoisted(() =>
  vi.fn(async function (): Promise<{
    amountRefundedPaise: number;
    refundPct: number;
    rail: string;
    pending?: boolean;
  }> {
    return {
      amountRefundedPaise: 100_000,
      refundPct: 100,
      rail: "GATEWAY",
    };
  }),
);
// The notify-me hooks are pinned by their own suites; here they stage nothing.
vi.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: vi.fn(async function () {
    return { pages: [], email: null };
  }),
  finishSeatOpenedNotices: vi.fn(async () => undefined),
  markEventWaitlistBooked: vi.fn(async function () {
    return { count: 0 };
  }),
  expireEventWaitlist: vi.fn(async function () {
    return { expired: 0, purged: 0 };
  }),
  hasLapsedEventWaitlist: vi.fn(async () => false),
}));
const notifySeatRemoved = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("@/lib/booking/seat-removed-notice", () => ({
  notifySeatRemoved: (...a: unknown[]) => notifySeatRemoved(...a),
}));
vi.mock("../../lib/payments/operations/event-refunds", () => ({
  refundRemovedAttendeeSeat: (...a: unknown[]) => refundSeat(...(a as [])),
  // The paid ₹1,000 webinar seat's share: nothing delivered, so the balance.
  releasedSeatShareTx: async () => ({ kind: "owe", amountPaise: 100_000 }),
}));

const stampRefundOwed = vi.hoisted(() => vi.fn(async () => true));
const driveRefundOwed = vi.hoisted(() =>
  vi.fn(async function () {
    return { kind: "settled" };
  }),
);
vi.mock("../../lib/payments/operations/refund-owed", () => ({
  stampRefundOwed: (...a: unknown[]) => stampRefundOwed(...(a as [])),
  driveRefundOwed: (...a: unknown[]) => driveRefundOwed(...(a as [])),
}));

const generation = vi.hoisted(() => new Date("2026-09-01T00:02:00Z"));
const persistSeatRevocationInTx = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]): Promise<Date | null> => generation),
);
const revokeEndedSeatAccess = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../lib/stream/access-revocation", () => ({
  persistSeatRevocationInTx: (...a: unknown[]) =>
    persistSeatRevocationInTx(...a),
  revokeEndedSeatAccess: (...a: unknown[]) => revokeEndedSeatAccess(...a),
}));

const joinedAt = vi.hoisted(() => new Date("2026-09-01T00:00:00Z"));
const slot = vi.hoisted(() => ({
  startsAt: new Date(),
  movedAt: null as Date | null,
}));
// The CAS returns the moved seat, so its SEAT history row can be written.
const release = vi.hoisted(() =>
  vi.fn(async (_args?: unknown) => [
    { id: "part-1", appointmentId: "apt-1", userId: "u-1", role: "LEARNER" },
  ]),
);
const seatHistory = vi.hoisted(() =>
  vi.fn(async function (_args?: unknown) {
    return { count: 1 };
  }),
);
vi.mock("../../lib/prisma", () => {
  const tx = {
    // The seat and payment row locks the leave holds before its clock.
    $queryRaw: vi.fn(async () => []),
    appointmentParticipant: {
      findFirst: vi.fn(async function () {
        return {
          id: "part-1",
          status: "CONFIRMED",
          appointmentId: "apt-1",
          createdAt: joinedAt,
          refundWindowHours: null,
        };
      }),
      updateManyAndReturn: (a: unknown) => release(a),
    },
    bookingStatusHistory: { createMany: (a: unknown) => seatHistory(a) },
    webinar: {
      findUnique: vi.fn(async function () {
        return {
          webinarPlan: { refundWindowHours: 24 },
        };
      }),
    },
    appointmentOccurrence: { findFirst: vi.fn(async () => slot) },
    payment: {
      findFirst: vi.fn(async function () {
        return {
          id: "pay-1",
          amountPaise: 100_000,
          originalAmountPaise: 100_000,
          paymentIntent: "order_1",
          currency: "INR",
          createdAt: joinedAt,
          refunds: [],
          disputes: [],
          appointment: { cancellationPolicy: null },
        };
      }),
    },
  };
  return {
    __esModule: true,
    default: {
      appointment: {
        findFirst: vi.fn(async function () {
          return { id: "apt-1" };
        }),
      },
      $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    },
  };
});

import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { isHostMove } from "@/lib/booking/class-series";
import { leaveEventSeat } from "@/lib/booking/seat-leave";
import type { SeatLeaveClick } from "@/schemas/seat-leave";
import {
  finishSeatOpenedNotices,
  stageSeatOpenedNotices,
} from "@/lib/booking/event-waitlist";

/** The terms the leave dialog shows for the paid ₹1,000 seat below. */
const SHOWN = {
  expectedRefundPaise: 100_000,
  expectedCreditRestoresInFull: false,
  expectedPaid: true,
};
const leave = (
  isSelfLeave = true,
  /** Null sends no quote. */
  expected: SeatLeaveClick | null = isSelfLeave ? SHOWN : null,
) =>
  leaveEventSeat({
    kind: "webinar",
    eventId: "web-1",
    userId: "u-1",
    actorUserId: isSelfLeave ? "u-1" : "u-host",
    isSelfLeave,
    ...(expected ? { expected } : {}),
  });
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000);

beforeEach(() => {
  vi.clearAllMocks();
  slot.movedAt = null;
});

it("refuses 20 h before a 24 h window and never releases the seat", async () => {
  slot.startsAt = inHours(20);
  await expect(leave()).rejects.toMatchObject({
    code: "REFUND_WINDOW_CLOSED",
  });
  await expect(leave()).rejects.toBeInstanceOf(BookingRuleError);
  expect(release).not.toHaveBeenCalled();
  expect(refundSeat).not.toHaveBeenCalled();
  expect(stageSeatOpenedNotices).not.toHaveBeenCalled();
});

it("releases and refunds the balance 30 h before, keyed on the seat", async () => {
  slot.startsAt = inHours(30);
  await leave();
  expect(release).toHaveBeenCalledTimes(1);
  expect(refundSeat).toHaveBeenCalledWith(
    expect.objectContaining({
      amountPaise: 100_000,
      dedupeKey: "seat-leave:part-1",
    }),
  );
});

it.each([
  ["a self-leave", true, "self_leave", "u-1", undefined],
  ["an organiser removal", false, "organiser_removal", "u-host", "u-host"],
])(
  "%s writes its SEAT row on the release's CAS, and marks only a removal",
  async (_label, isSelfLeave, reason, actor, removedBy) => {
    slot.startsAt = inHours(30);
    await leave(isSelfLeave);
    expect(release).toHaveBeenCalledWith({
      where: {
        AND: [
          { id: "part-1", role: "LEARNER" },
          { status: { in: ["CONFIRMED"] } },
        ],
      },
      data: {
        status: "CANCELLED",
        ...(removedBy ? { removedByUserId: removedBy } : {}),
      },
      select: { id: true, appointmentId: true, userId: true, role: true },
    });
    expect(seatHistory).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          entity: "SEAT",
          entityId: "part-1",
          appointmentId: "apt-1",
          fromStatus: "CONFIRMED",
          toStatus: "CANCELLED",
          reason,
          actorUserId: actor,
        }),
      ],
    });
  },
);

it("stages the seat-opened notice in the release commit and finishes it after", async () => {
  slot.startsAt = inHours(30);
  const staged = { pages: [], email: null };
  vi.mocked(stageSeatOpenedNotices, { deep: true }).mockResolvedValueOnce(
    staged,
  );
  await leave();
  expect(stageSeatOpenedNotices).toHaveBeenCalledWith(
    expect.anything(),
    expect.any(String),
    expect.any(Date),
  );
  expect(finishSeatOpenedNotices).toHaveBeenCalledWith(staged);
});

it("stamps the refund owed in the release commit, so a crash after it is re-driven", async () => {
  slot.startsAt = inHours(30);
  refundSeat.mockRejectedValueOnce(new Error("function died mid-refund"));
  await expect(leave()).rejects.toThrow("function died mid-refund");
  expect(release).toHaveBeenCalledTimes(1);
  expect(stampRefundOwed).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      paymentId: "pay-1",
      amountPaise: 100_000,
      key: "seat-leave:part-1:pay:pay-1",
    }),
  );
  expect(driveRefundOwed).not.toHaveBeenCalled();
});

it("writes the seat revocation through the release transaction, so a stalled refund cannot lose it", async () => {
  slot.startsAt = inHours(30);
  refundSeat.mockRejectedValueOnce(new Error("refund stalled"));
  await expect(leave()).rejects.toThrow("refund stalled");
  expect(persistSeatRevocationInTx).toHaveBeenCalledWith(
    expect.objectContaining({ appointmentParticipant: expect.anything() }),
    "apt-1",
    ["u-1"],
  );
  const written = persistSeatRevocationInTx.mock.invocationCallOrder[0];
  expect(release.mock.invocationCallOrder[0]).toBeLessThan(written);
  expect(written).toBeLessThan(refundSeat.mock.invocationCallOrder[0]);
  expect(revokeEndedSeatAccess).not.toHaveBeenCalled();
});

it("drives nothing when the release transaction throws after the write", async () => {
  slot.startsAt = inHours(30);
  vi.mocked(stageSeatOpenedNotices, { deep: true }).mockRejectedValueOnce(
    new Error("staging failed"),
  );
  await expect(leave()).rejects.toThrow("staging failed");
  expect(persistSeatRevocationInTx).toHaveBeenCalledTimes(1);
  expect(refundSeat).not.toHaveBeenCalled();
  expect(revokeEndedSeatAccess).not.toHaveBeenCalled();
});

it("drives the seat row the release committed, at its generation", async () => {
  slot.startsAt = inHours(30);
  await leave();
  expect(revokeEndedSeatAccess).toHaveBeenCalledWith(
    "apt-1",
    ["u-1"],
    generation,
  );
});

it("settles the marker after the refund under the same key", async () => {
  slot.startsAt = inHours(30);
  await leave();
  expect(refundSeat).toHaveBeenCalledWith(
    expect.objectContaining({ paymentId: "pay-1" }),
  );
  expect(driveRefundOwed).toHaveBeenCalledWith(
    expect.objectContaining({ key: "seat-leave:part-1:pay:pay-1" }),
    expect.anything(),
  );
});

it("waives the window for a session the host moved after the purchase", async () => {
  slot.startsAt = inHours(20);
  slot.movedAt = new Date();
  await leave();
  expect(refundSeat).toHaveBeenCalledWith(
    expect.objectContaining({ amountPaise: 100_000 }),
  );
});

it("an organiser removal from a webinar refunds the balance, organiser-initiated", async () => {
  slot.startsAt = inHours(1);
  await leave(false);
  expect(refundSeat).toHaveBeenCalledWith(
    expect.objectContaining({
      amountPaise: 100_000,
      initiatedBy: "organiser",
    }),
  );
});

it("tells an attendee removed from a free seat, who gets no refund notice", async () => {
  slot.startsAt = inHours(1);
  await leave(false);
  expect(notifySeatRemoved).not.toHaveBeenCalled();
  const { default: db } = (await import("../../lib/prisma")) as {
    default: {
      $transaction: (fn: (t: unknown) => unknown) => Promise<unknown>;
    };
  };
  const tx = (await db.$transaction((t) => t)) as {
    payment: { findFirst: Mock };
  };
  tx.payment.findFirst.mockResolvedValueOnce({
    id: "pay-free",
    amountPaise: 0,
    originalAmountPaise: 0,
    paymentIntent: "free_1",
    currency: "INR",
    createdAt: joinedAt,
    refunds: [],
    disputes: [],
    appointment: { cancellationPolicy: null },
  });
  refundSeat.mockResolvedValueOnce({
    amountRefundedPaise: 0,
    refundPct: 100,
    rail: null as unknown as string,
  });
  await leave(false);
  await new Promise((resolve) => setImmediate(resolve));
  expect(notifySeatRemoved).toHaveBeenCalledWith(
    expect.objectContaining({ attendeeUserId: "u-1" }),
  );
});

it("a host removal whose refund is still settling says the refund has started", async () => {
  slot.startsAt = inHours(1);
  refundSeat.mockResolvedValueOnce({
    amountRefundedPaise: 50_000,
    refundPct: 100,
    rail: "GATEWAY",
    pending: true,
  });
  await leave(false);
  await new Promise((resolve) => setImmediate(resolve));
  expect(notifySeatRemoved).toHaveBeenCalledWith(
    expect.objectContaining({
      attendeeUserId: "u-1",
      refundText: expect.stringContaining("refund has started"),
    }),
  );
});

it("a re-plan with unchanged times is not a move; a changed one is", () => {
  const prior = {
    ordinal: 3,
    startsAt: inHours(40),
    endsAt: inHours(41),
  };
  const moves = { isReschedule: false, freedWindows: [prior] };
  expect(isHostMove({ ...prior }, moves)).toBe(false);
  expect(isHostMove({ ...prior, startsAt: inHours(42) }, moves)).toBe(true);
});

it("refuses a class exit without the exit right (#1780 E-5)", async () => {
  const mocked = (await import("../../lib/prisma")) as unknown as {
    default: { $transaction: Mock };
  };
  mocked.default.$transaction.mockImplementationOnce(
    async (fn: (t: unknown) => unknown) =>
      fn({
        $queryRaw: async () => [],
        appointmentParticipant: {
          findFirst: async () => ({
            id: "part-1",
            status: "CONFIRMED",
            appointmentId: "apt-1",
            createdAt: joinedAt,
            refundWindowHours: null,
          }),
          updateManyAndReturn: release,
        },
        appointment: {
          findUnique: async () => ({
            class: { classPlan: { totalSessions: 12 } },
          }),
        },
        appointmentOccurrence: {
          findMany: async () => [],
          findFirst: async () => null,
        },
        // The leave reads the seat's payment once, before the rule runs.
        payment: { findFirst: async () => null },
      }),
  );
  await expect(
    leaveEventSeat({
      kind: "class",
      eventId: "cls-1",
      userId: "u-1",
      actorUserId: "u-1",
      isSelfLeave: true,
      exit: true,
    }),
  ).rejects.toMatchObject({ code: "EXIT_NOT_AVAILABLE" });
  expect(release).not.toHaveBeenCalled();
});

describe("a learner's leave commits only the refund the dialog showed", () => {
  const seatTx = async () => {
    const { default: db } = (await import("../../lib/prisma")) as {
      default: {
        $transaction: (fn: (t: unknown) => unknown) => Promise<unknown>;
      };
    };
    return (await db.$transaction((t) => t)) as {
      payment: { findFirst: Mock };
    };
  };
  // The seat's CAS runs inside the transaction the refusal rolls back (pinned on Postgres); nothing after it runs.
  const nothingWritten = () => {
    expect(persistSeatRevocationInTx).not.toHaveBeenCalled();
    expect(stampRefundOwed).not.toHaveBeenCalled();
    expect(stageSeatOpenedNotices).not.toHaveBeenCalled();
    expect(refundSeat).not.toHaveBeenCalled();
  };

  it("refuses a paid leave that carries no quote, answering the current one", async () => {
    slot.startsAt = inHours(30);
    await expect(leave(true, null)).rejects.toMatchObject({
      httpStatus: 409,
      code: "REFUND_QUOTE_REQUIRED",
      terms: { refundPaise: 100_000, creditRestoresInFull: false, paid: true },
    });
    nothingWritten();
  });

  it("refuses a quote the commit no longer matches, with the new amount", async () => {
    slot.startsAt = inHours(30);
    await expect(
      leave(true, { ...SHOWN, expectedRefundPaise: 75_000 }),
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: "REFUND_QUOTE_CHANGED",
      terms: { refundPaise: 100_000, paid: true },
    });
    nothingWritten();
  });

  it("refuses a click made on the unpaid seat once its payment has landed", async () => {
    slot.startsAt = inHours(30);
    await expect(
      leave(true, { expectedRefundPaise: 0, expectedPaid: false }),
    ).rejects.toMatchObject({
      code: "REFUND_QUOTE_CHANGED",
      message: expect.stringContaining("payment just went through"),
      terms: { refundPaise: 100_000, paid: true },
    });
    nothingWritten();
  });

  it.each([
    [
      "a free seat",
      {
        id: "pay-free",
        amountPaise: 0,
        originalAmountPaise: 0,
        paymentIntent: "free_1",
        currency: "INR",
        createdAt: joinedAt,
        refunds: [],
        disputes: [],
        appointment: { cancellationPolicy: null },
      },
    ],
    ["an unpaid seat", null],
  ])("%s leaves without a quote", async (_label, payment) => {
    slot.startsAt = inHours(30);
    (await seatTx()).payment.findFirst.mockResolvedValueOnce(payment);
    await leave(true, null);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
