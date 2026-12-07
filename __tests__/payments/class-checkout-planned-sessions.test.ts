/**
 * @jest-environment node
 */

/**
 * #1554 — a class's "fully scheduled" gate and its engagement meter count
 * PLANNED sessions: a RESCHEDULED row is a session awaiting its new time, not
 * a missing one. Excluding it blocked every enrollment for the length of an
 * open reschedule and under-counted the engagements the seat buys.
 *
 * Mocks mirror consultation-occurrence-parity.test.ts: everything lib/payments/checkout
 * touches at module scope is stubbed so the one exported handler can run
 * against a hand-built transaction.
 */

jest.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => fn(),
}));
jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  startSpan: (_o: unknown, fn: () => unknown) => fn(),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {},
}));
jest.mock("../../lib/payments/operations/refund", () => ({
  __esModule: true,
  refundPayment: jest.fn(),
}));
jest.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  createEarningsFromPayment: jest.fn(),
  reverseEarningsForPayment: jest.fn(),
}));
jest.mock("../../lib/email", () => ({
  __esModule: true,
  sendPaymentSuccessEmail: jest.fn(),
  sendPaymentFailedEmail: jest.fn(),
}));
jest.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyPaymentSuccess: jest.fn(),
  notifyPaymentFailed: jest.fn(),
  notifyAppointmentBooked: jest.fn(),
}));
jest.mock("../../lib/referrals/service", () => ({
  __esModule: true,
}));
jest.mock("../../actions/stream/chat/event-channel.action", () => ({
  __esModule: true,
  addUserToEventChannel: jest.fn(),
}));
jest.mock("../../actions/stream/chat/channel.action", () => ({
  __esModule: true,
  createDirectMessageChannel: jest.fn(),
}));
jest.mock("../../lib/stream-logger", () => ({
  __esModule: true,
  streamLogger: { info: jest.fn(), error: jest.fn() },
}));
jest.mock("../../lib/enterprise/system-events", () => {
  return {
    __esModule: true,
    recordSystemError: () => Promise.resolve(),
    recordSystemErrorSafe: () => Promise.resolve(),
  };
});
jest.mock("../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: jest.fn().mockResolvedValue(true),
}));
jest.mock("../../lib/payments/utils/slot-validation", () => ({
  __esModule: true,
  validateSlotTiming: jest.fn().mockReturnValue(null),
}));
jest.mock("../../lib/events/capacity", () => ({
  __esModule: true,
  getWebinarCapacity: jest.fn(),
  getClassCapacity: jest.fn().mockReturnValue({ isFull: false }),
}));

import { handleClassCheckout } from "../../lib/payments/checkout/handlers/class";
import type { Tx } from "../../lib/prisma";
import type { CheckoutInput } from "../../schemas/checkout";

const HOUR = 60 * 60 * 1000;
const future = (days: number) => new Date(Date.now() + days * 24 * HOUR);

function occurrence(
  id: string,
  startsAt: Date,
  completionStatus = "SCHEDULED",
) {
  return {
    id,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative: completionStatus === "RESCHEDULED",
    completionStatus,
    deletedAt: null,
  };
}

/** A four-session class where session 2 has been released for rescheduling. */
function txWith(
  occurrences: ReturnType<typeof occurrence>[],
  plan: {
    pricePaise?: number;
    totalSessions?: number;
    lateJoinUntilSession?: number | null;
  } = {},
) {
  const createMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx = {
    class: {
      findUnique: jest.fn().mockResolvedValue({
        id: "class-1",
        classPlan: {
          pricePaise: 100_000,
          totalSessions: 4,
          lateJoinUntilSession: null,
          ...plan,
          consultantProfile: { userId: "consultant-user" },
        },
        appointment: { id: "appt-class", occurrences, participants: [] },
      }),
    },
    appointmentOccurrence: {
      findMany: jest.fn().mockResolvedValue(occurrences),
    },
    appointmentParticipant: {
      createMany,
      // The stamp finds the HELD seat the insert above wrote.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    // The buyer's earlier payment on the class, read before the seat write: none.
    payment: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  return tx as unknown as Tx;
}

const PLANNED = [
  occurrence("s1", future(7)),
  occurrence("s2", future(14), "RESCHEDULED"),
  occurrence("s3", future(21)),
  occurrence("s4", future(28)),
];

it("counts a RESCHEDULED session as planned: the gate opens and the meter says four", async () => {
  const tx = txWith(PLANNED);
  const result = await handleClassCheckout(
    tx,
    { eventId: "class-1" } as unknown as CheckoutInput,
    "buyer-1",
    false,
  );

  expect(result.engagementsConsumed).toBe(4);
  expect(result.slotsLinked).toBe(4);
  // One seat on the class wrapper, held until the payment captures.
  expect(
    (tx.appointmentParticipant.createMany as jest.Mock).mock.calls[0][0].data,
  ).toEqual([
    expect.objectContaining({
      appointmentId: "appt-class",
      userId: "buyer-1",
      role: "CONSULTEE",
      status: "HELD",
    }),
  ]);
  // And the read itself keeps the released row: only a cancelled or deleted
  // session is out of the plan.
  const args = (tx.class.findUnique as jest.Mock).mock.calls[0][0];
  expect(args.include.appointment.include.occurrences.where).toEqual({
    deletedAt: null,
    completionStatus: { not: "CANCELLED" },
  });
});

it("still refuses a class that is genuinely short of sessions", async () => {
  await expect(
    handleClassCheckout(
      txWith(PLANNED.slice(0, 3)),
      { eventId: "class-1" } as unknown as CheckoutInput,
      "buyer-1",
      false,
    ),
  ).rejects.toThrow(/not fully scheduled yet \(3 of 4 sessions\)/);
});

describe("#1819 — late join", () => {
  // Eight weekly sessions; the first `started` have already begun.
  const eight = (started: number) =>
    Array.from({ length: 8 }, (_, i) => ({
      ...occurrence(`s${i + 1}`, future(7 * (i + 1 - started))),
      ordinal: i + 1,
    }));
  const buy = (tx: Tx, quoted: number | null = null) =>
    handleClassCheckout(
      tx,
      { eventId: "class-1" } as unknown as CheckoutInput,
      "buyer-1",
      false,
      quoted,
    );
  const stamped = (tx: Tx) =>
    (tx.appointmentParticipant.updateMany as jest.Mock).mock.calls.at(-1)[0]
      .data;

  it("prices an on-time join in full and stamps every session", async () => {
    const tx = txWith(eight(0), { pricePaise: 99_999, totalSessions: 8 });
    expect((await buy(tx)).amount).toBe(99_999);
    expect(stamped(tx).sessionsPurchased).toBe(8);
  });

  it("prices a join before session 5 of 8 at 4/8, floored in the buyer's favour", async () => {
    const tx = txWith(eight(4), {
      pricePaise: 99_999,
      totalSessions: 8,
      lateJoinUntilSession: 6,
    });
    expect((await buy(tx, 4)).amount).toBe(49_999);
    expect(stamped(tx).sessionsPurchased).toBe(4);
  });

  it("meters a late joiner for the sessions bought, not the whole batch", async () => {
    const tx = txWith(eight(4), {
      pricePaise: 99_999,
      totalSessions: 8,
      lateJoinUntilSession: 6,
    });
    const result = await buy(tx, 4);
    expect(result.engagementsConsumed).toBe(4);
    expect(result.engagementIds).toEqual(["s5", "s6", "s7", "s8"]);
  });

  it("meters a rescheduled session once, on its replacement row", async () => {
    const rows = eight(4);
    // Released before session 5 starts, so it sorts ahead of it by time.
    const tombstone = {
      ...occurrence(
        "s6-old",
        new Date(rows[4].startsAt.getTime() - 1),
        "RESCHEDULED",
      ),
      ordinal: 6,
    };
    const tx = txWith([...rows.slice(0, 4), tombstone, ...rows.slice(4)], {
      totalSessions: 8,
      lateJoinUntilSession: 6,
    });
    const result = await buy(tx, 4);
    expect(result.engagementIds).toEqual(["s5", "s6", "s7", "s8"]);
  });

  it("closes enrolment once session 1 starts when the host set no cutoff", async () => {
    const tx = txWith(eight(1), { totalSessions: 8 });
    await expect(buy(tx)).rejects.toMatchObject({ code: "ENROLMENT_CLOSED" });
  });

  it("refuses a stale quote when a session started after it was priced", async () => {
    const tx = txWith(eight(4), { totalSessions: 8, lateJoinUntilSession: 6 });
    await expect(buy(tx, 5)).rejects.toMatchObject({
      code: "CLASS_PRICE_CHANGED",
    });
  });
});
