/**
 * @vitest-environment node
 */

/**
 * A learner who bought before the host moved one session may take that one
 * session's share back until it starts, once per session number, and nothing
 * else about the class opens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorld,
  hosted,
  OPEN,
  paidSeat,
  VIEWER,
  WEEK,
} from "../fixtures/class-move-world.vt";
const refundBookingPayment = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (args: unknown) => refundBookingPayment(args),
}));

import prisma from "@/lib/prisma";
import { moveClassSessions } from "@/lib/booking/class-session-move";
import { skipClassMakeUp } from "@/lib/booking/class-sessions";
import { queueCreditSessionTx } from "@/lib/booking/credit-session-item";
import {
  giveUpMovedSession,
  readSeatMovedSessions,
} from "@/lib/booking/moved-session-share";
import { readSeatOrder } from "@/lib/booking/seat-session-refund";
import { sessionKeyAlreadyReturned } from "@/lib/booking/session-number-refunds";
import { HOST } from "../fixtures/draft-hold-world.vt";
import { freezeDateAt } from "../fixtures/frozen-date.vt";
import type { Row } from "../fixtures/mem-db.vt";

const SESSION = "class-session-3";
const NEW_START = new Date(OPEN.getTime() + 2 * WEEK);
const OLD_START = new Date(NEW_START.getTime() + 8 * 3_600_000);
const UNIT = 100_000;

/** The class with session 3 already moved to ten o'clock on its Wednesday. */
async function movedWorld(edit?: Parameters<typeof paidSeat>[1]) {
  const world = buildWorld("weekly", 4, [paidSeat("learner", edit)]);
  await moveClassSessions({
    hosted,
    moves: [{ occurrenceId: SESSION, startsAt: NEW_START }],
    actorUserId: HOST.userId,
    viewer: VIEWER,
  });
  // The refund door's row, as the payment and the key both read it back.
  refundBookingPayment.mockImplementation(
    async (args: { dedupeKey: string; amountPaise: number }) => {
      const row: Row = {
        id: "refund-1",
        paymentId: "pay-learner",
        dedupeKey: args.dedupeKey,
        amountPaise: args.amountPaise,
        status: "SUCCEEDED",
        metadata: null,
      };
      world.tx.refund.rows.push(row);
      (world.tx.payment.rows[0].refunds as Row[]).push(row);
      return { refundId: "refund-1", amountRefundedPaise: args.amountPaise };
    },
  );
  return world;
}
const giveUp = (
  shown: { amountPaise: number; credit?: boolean } = { amountPaise: UNIT },
) =>
  giveUpMovedSession({
    appointmentId: "class",
    occurrenceId: SESSION,
    userId: "learner",
    shown: { credit: false, ...shown },
  });
const offers = async () =>
  readSeatMovedSessions(
    prisma,
    "class",
    await readSeatOrder(prisma, "class", "learner"),
  );
const CREDIT = {
  payment: { paymentIntent: "free_credit", amountPaise: 0 },
};

beforeEach(() => {
  vi.clearAllMocks();
  freezeDateAt("2026-12-21T08:00:00.000Z");
});
afterEach(() => vi.useRealTimers());

it("offers only the moved session, with its old time and the server's figure", async () => {
  await movedWorld();
  await expect(offers()).resolves.toEqual([
    {
      occurrenceId: SESSION,
      ordinal: 3,
      movedFrom: OLD_START,
      share: { amountPaise: UNIT, credit: false, taken: null },
    },
  ]);
});

it("refunds that one share under the session's own key and keeps the seat; a repeat answers the same refund", async () => {
  const world = await movedWorld();
  await expect(giveUp()).resolves.toMatchObject({
    refundId: "refund-1",
    amountRefundedPaise: UNIT,
  });
  expect(refundBookingPayment).toHaveBeenCalledWith(
    expect.objectContaining({
      dedupeKey: `occ:${SESSION}:pay:pay-learner`,
      amountPaise: UNIT,
      keepSeat: true,
    }),
  );
  expect(world.tx.appointmentParticipant.rows[0].status).toBe("CONFIRMED");
  await expect(giveUp()).resolves.toMatchObject({
    refundId: "refund-1",
    amountRefundedPaise: UNIT,
  });
  expect(refundBookingPayment).toHaveBeenCalledTimes(1);
  await expect(offers()).resolves.toMatchObject([
    { share: { taken: "refunded" } },
  ]);
});

it("says a refund the bank has not settled is pending, in the door's answer and on the page", async () => {
  const world = await movedWorld();
  refundBookingPayment.mockImplementationOnce(async (args) => {
    (world.tx.payment.rows[0].refunds as Row[]).push({
      dedupeKey: args.dedupeKey,
      amountPaise: args.amountPaise,
      status: "PENDING",
      metadata: null,
    });
    return {
      refundId: "refund-1",
      amountRefundedPaise: args.amountPaise,
      status: "PENDING",
    };
  });

  await expect(giveUp()).resolves.toMatchObject({ status: "PENDING" });
  await expect(offers()).resolves.toMatchObject([
    { share: { amountPaise: UNIT, taken: "pending" } },
  ]);
});

it("says a refund that is owed and not sent is owed", async () => {
  const world = await movedWorld();
  world.tx.payment.rows[0].refundOwedKey = `occ:${SESSION}:pay:pay-learner`;
  await expect(offers()).resolves.toMatchObject([
    { share: { amountPaise: UNIT, taken: "owed" } },
  ]);
});

it("gives at most what is left on the payment, and then reads that amount as returned", async () => {
  await movedWorld({
    payment: {
      refunds: [
        {
          dedupeKey: "admin-refund:x",
          amountPaise: 340_000,
          status: "SUCCEEDED",
          metadata: null,
        },
      ],
    },
  });
  await expect(offers()).resolves.toMatchObject([
    { share: { amountPaise: 60_000, taken: null } },
  ]);
  await giveUp({ amountPaise: 60_000 });
  await expect(offers()).resolves.toMatchObject([
    { share: { amountPaise: 60_000, taken: "refunded" } },
  ]);
});

it("leaves nothing to refund for that number under a later make-up's key", async () => {
  const world = await movedWorld();
  await giveUp();
  world.occurrences.rows.push({
    ...world.occurrences.rows.find((row) => row.id === SESSION),
    id: "make-up-of-3",
    appointment: { classId: "class-event" },
  });
  await expect(
    sessionKeyAlreadyReturned(prisma, {
      paymentId: "pay-learner",
      key: "occ:make-up-of-3:pay:pay-learner",
    }),
  ).resolves.toBe(true);
});

describe("no offer, and the door refuses", () => {
  const refused = async () => {
    await expect(giveUp()).rejects.toMatchObject({
      code: "MOVED_SHARE_UNAVAILABLE",
    });
    expect(refundBookingPayment).not.toHaveBeenCalled();
  };
  it.each([
    [
      "a free seat, which still sees the old time",
      {
        payment: {
          paymentIntent: "free_seat",
          amountPaise: 0,
          originalAmountPaise: 0,
        },
      },
      [
        {
          occurrenceId: SESSION,
          ordinal: 3,
          movedFrom: OLD_START,
          share: null,
        },
      ],
    ],
    [
      "a seat that does not hold the session",
      { seat: { sessionsSold: [1, 2, 4] } },
      [
        {
          occurrenceId: SESSION,
          ordinal: 3,
          movedFrom: OLD_START,
          share: null,
        },
      ],
    ],
    [
      "a payment with nothing left to refund",
      {
        payment: {
          refunds: [
            {
              dedupeKey: "admin-refund:x",
              amountPaise: 400_000,
              status: "SUCCEEDED",
              metadata: null,
            },
          ],
        },
      },
      [
        {
          occurrenceId: SESSION,
          ordinal: 3,
          movedFrom: OLD_START,
          share: null,
        },
      ],
    ],
  ])("%s", async (_who, edit, expected) => {
    await movedWorld(edit);
    await expect(offers()).resolves.toEqual(expected);
    await refused();
  });

  it("while a payment dispute is open on the seat", async () => {
    const world = await movedWorld();
    world.tx.dispute.rows.push({
      id: "dispute-1",
      paymentId: "pay-learner",
      status: "NEEDS_RESPONSE",
    });
    await expect(offers()).resolves.toMatchObject([{ share: null }]);
    await refused();
  });

  it("a learner who bought after the move, who never saw the old time", async () => {
    const world = await movedWorld();
    for (const row of [
      world.tx.appointmentParticipant.rows[0],
      world.tx.payment.rows[0],
    ]) {
      row.createdAt = new Date("2026-12-21T09:00:00.000Z");
    }
    await expect(offers()).resolves.toEqual([]);
    await refused();
  });

  it("from the moment the session starts, and not a moment before", async () => {
    await movedWorld();
    vi.setSystemTime(NEW_START);
    await refused();
    vi.setSystemTime(new Date(NEW_START.getTime() - 1));
    await expect(giveUp()).resolves.toMatchObject({
      amountRefundedPaise: UNIT,
    });
  });

  it("once the host has cancelled it: the make-up and the 14-day refund take over", async () => {
    const world = await movedWorld();
    Object.assign(
      world.occurrences.rows.find((row) => row.id === SESSION) ?? {},
      { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
    );
    await expect(offers()).resolves.toEqual([]);
    await refused();
  });
});

it("refuses a figure that is no longer the server's, and refunds nothing", async () => {
  await movedWorld();
  await expect(giveUp({ amountPaise: 90_000 })).rejects.toMatchObject({
    code: "MOVED_SHARE_CHANGED",
  });
  expect(refundBookingPayment).not.toHaveBeenCalled();
});

it("a seat paid in credit gets one item for a person, whoever asks and however often", async () => {
  const world = await movedWorld(CREDIT);
  await expect(offers()).resolves.toMatchObject([
    { share: { amountPaise: 0, credit: true, taken: null } },
  ]);
  const credit = { amountPaise: 0, credit: true };
  await expect(giveUp(credit)).resolves.toMatchObject({ rail: "CREDITS" });
  await expect(giveUp(credit)).resolves.toMatchObject({ rail: "CREDITS" });
  // The 14-day job, had the host cancelled the session afterwards.
  await queueCreditSessionTx(world.tx as never, {
    appointmentId: "class",
    occurrenceId: SESSION,
    ordinal: 3,
    payment: { id: "pay-learner", amountPaise: 0 },
    seat: { joinedAt: new Date("2026-12-01"), sessionsSold: [1, 2, 3, 4] },
    cause: "session 3 missed and not made up",
  });
  expect(world.tx.systemEvent.rows).toHaveLength(1);
  expect(world.tx.systemEvent.rows[0]).toMatchObject({
    correlationId: "partial-credit:pay-learner",
    context: { occurrenceId: SESSION },
  });
  expect(refundBookingPayment).not.toHaveBeenCalled();
});

it("skipping a make-up on a credit seat queues one item, though clicked twice and found again by the 14-day job", async () => {
  const world = buildWorld("weekly", 4, [paidSeat("learner", CREDIT)]);
  // The host cancelled session 3, and its live row is the make-up.
  Object.assign(
    world.occurrences.rows.find((row) => row.id === "missed") ?? {},
    {
      ordinal: 3,
    },
  );
  const skip = () =>
    skipClassMakeUp({
      appointmentId: "class",
      sourceOccurrenceId: "missed",
      userId: "learner",
    });
  await expect(skip()).resolves.toMatchObject({ rail: "CREDITS" });
  await expect(skip()).resolves.toMatchObject({ rail: "CREDITS" });
  // The host then cancels the make-up and its window lapses.
  await queueCreditSessionTx(world.tx as never, {
    appointmentId: "class",
    occurrenceId: SESSION,
    ordinal: 3,
    payment: { id: "pay-learner", amountPaise: 0 },
    seat: { joinedAt: new Date("2026-12-01"), sessionsSold: [1, 2, 3, 4] },
    cause: "session 3 missed and not made up",
  });
  expect(
    world.tx.systemEvent.rows.map((row) => [row.correlationId, row.context]),
  ).toEqual([
    [
      "partial-credit:pay-learner",
      expect.objectContaining({ occurrenceId: "missed" }),
    ],
  ]);
});
