/**
 * The whole-event doors size every paid seat as a released seat, on real
 * Postgres: an ₹8,000 class seat, eight ₹1,000 sessions, two delivered, owes
 * ₹6,000 in all whichever door ends the class. A recorded hand settlement
 * counts once; an unrecorded refund on a seat's payment parks that seat for a
 * person with one operator row, and the other seats are paid. Doors: the host's
 * series cancel (the real cancel route) and a ban of the host.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost, type SeededHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { banLearner } from "./harness-ban";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import {
  settleOwedByHand,
  stampOwedOrHeld,
} from "../../../lib/payments/operations/refund-owed";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import { SEAT_SHARE_UNRECORDED_PREFIX } from "../../../lib/payments/operations/refund-purpose";

/** ₹8,000 a seat, eight ₹1,000 sessions, two delivered: ₹6,000 undelivered. */
const SHAPE = { price: 800_000, sessions: 8, delivered: 2 };
const UNIT = SHAPE.price / SHAPE.sessions;
const UNDELIVERED = UNIT * (SHAPE.sessions - SHAPE.delivered);

refundOnRowsEachTest();

type Seat = { userId: string; paymentId: string };
type Class = Awaited<ReturnType<typeof seedClassUnderWay>>;

/** The host cancelled session 3 and its ₹1,000 is owed under the session's own key. */
async function sessionThreeOwed(cls: Class, seat: Seat) {
  const occurrenceId = cls.occurrenceIds[SHAPE.delivered];
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
  });
  await prisma.$transaction((tx) =>
    stampOwedOrHeld(tx, {
      paymentId: seat.paymentId,
      amountPaise: UNIT,
      key: occurrenceRefundKey(occurrenceId, seat.paymentId),
      reason: "session cancelled by the host",
    }),
  );
}

/** The operator's refund door with its record: the hand refund settles the owed marker it pays. */
const recordedHandRefund = (paymentId: string, handPaise: number) =>
  prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { amount: true, ...REFUNDABLE_BALANCE_SELECT },
    });
    const settled = await settleOwedByHand(tx, paymentId, {
      kind: "amount",
      handPaise,
      refundableBeforePaise: refundableBalancePaise(
        Number(payment.amount),
        payment,
      ),
    });
    await tx.refund.create({
      data: {
        paymentId,
        amountPaise: BigInt(handPaise),
        status: "SUCCEEDED",
        cascadedAt: new Date(),
        refundId: `rfnd_hand_${randomUUID()}`,
        dedupeKey: `admin-refund:ops:${paymentId}:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        metadata: settled ? { settledOwed: settled } : {},
      },
    });
  });

/** The plain refund door: money out with no record of what it paid for. */
const plainRefund = (
  paymentId: string,
  amountPaise: number,
  args: { dedupeKey?: string; status?: "SUCCEEDED" | "PENDING" } = {},
) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(amountPaise),
      status: args.status ?? "SUCCEEDED",
      refundId: `rfnd_plain_${randomUUID()}`,
      dedupeKey:
        args.dedupeKey ?? `admin-refund:ops:${paymentId}:${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

const operatorRows = (paymentId: string) =>
  prisma.systemEvent.count({
    where: { correlationId: `${SEAT_SHARE_UNRECORDED_PREFIX}${paymentId}` },
  });

const markerOf = async (paymentId: string) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { refundOwedKey: true },
    })
  ).refundOwedKey;

type Door = (host: SeededHost, cls: Class) => Promise<void>;

const doors: [string, Door][] = [
  [
    "the host's series cancel",
    async (host, cls) => {
      expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
    },
  ],
  [
    "a ban of the host",
    async (host) => {
      const summary = await banLearner(host.userId);
      expect(summary.engagementsCancelled).toBe(1);
    },
  ],
];

describe.each(doors)("%s sizes each seat as a released seat", (_, door) => {
  it("nothing else on the payment: every undelivered session, ₹6,000", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, SHAPE);
    const seat = await seatClassBuyer(cls, SHAPE);

    await door(host, cls);

    expect(await refundedPaise(seat.paymentId)).toBe(UNDELIVERED);
    expect(await markerOf(seat.paymentId)).toBeNull();
    expect(await operatorRows(seat.paymentId)).toBe(0);
  });

  it("a recorded ₹1,000 hand settlement of session 3: ₹5,000 more, ₹6,000 in all", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, SHAPE);
    const seat = await seatClassBuyer(cls, SHAPE);
    await sessionThreeOwed(cls, seat);
    await recordedHandRefund(seat.paymentId, UNIT);
    expect(await markerOf(seat.paymentId)).toBeNull();

    await door(host, cls);

    expect(await refundedPaise(seat.paymentId)).toBe(UNDELIVERED);
    expect(await operatorRows(seat.paymentId)).toBe(0);
  });

  it("an unrecorded ₹2,000 from the plain refund door: nothing sent for the seat, one operator row", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, SHAPE);
    const seat = await seatClassBuyer(cls, SHAPE);
    await plainRefund(seat.paymentId, 2 * UNIT);

    await door(host, cls);

    expect(await refundedPaise(seat.paymentId)).toBe(2 * UNIT);
    expect(await markerOf(seat.paymentId)).toBeNull();
    expect(await operatorRows(seat.paymentId)).toBe(1);
  });
});

describe("the host's series cancel on a class of three seats", () => {
  it("parks the seat with an unrecorded refund and pays the other two their share", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, SHAPE);
    const clear = await seatClassBuyer(cls, SHAPE);
    const unrecorded = await seatClassBuyer(cls, SHAPE);
    const recorded = await seatClassBuyer(cls, SHAPE);
    // Session 3's ₹1,000 refund is stuck at the gateway; the operator then sends ₹2,000 by hand.
    await plainRefund(unrecorded.paymentId, UNIT, {
      status: "PENDING",
      dedupeKey: occurrenceRefundKey(
        cls.occurrenceIds[SHAPE.delivered],
        unrecorded.paymentId,
      ),
    });
    await plainRefund(unrecorded.paymentId, 2 * UNIT);
    await sessionThreeOwed(cls, recorded);
    await recordedHandRefund(recorded.paymentId, UNIT);

    const res = await hostCancels(host, cls.appointmentId);

    expect(res.status).toBe(200);
    expect(await refundedPaise(clear.paymentId)).toBe(UNDELIVERED);
    expect(await refundedPaise(recorded.paymentId)).toBe(UNDELIVERED);
    expect(await refundedPaise(unrecorded.paymentId)).toBe(3 * UNIT);
    expect(await operatorRows(unrecorded.paymentId)).toBe(1);
    expect(await operatorRows(clear.paymentId)).toBe(0);
    expect(await operatorRows(recorded.paymentId)).toBe(0);
    const seats = await prisma.appointmentParticipant.findMany({
      where: { appointmentId: cls.appointmentId, role: "CONSULTEE" },
      select: { status: true },
    });
    expect(seats.map((s) => s.status)).toEqual([
      "CANCELLED",
      "CANCELLED",
      "CANCELLED",
    ]);
  });
});

describe("a seat released before any session was delivered: the balance, whatever an earlier refund was for", () => {
  it("a ₹500 webinar with ₹100 from the plain refund door, cancelled by the host before it starts: ₹400 more, no operator row", async () => {
    const webinar = await seedWebinar({ capacity: 10, price: 50_000 });
    const { payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    await plainRefund(payment.id, 10_000);

    expect(
      (await hostCancels(webinar.host, webinar.appointmentId)).status,
    ).toBe(200);

    expect(await refundedPaise(payment.id)).toBe(50_000);
    expect(await operatorRows(payment.id)).toBe(0);
  });

  it("an ₹8,000 class cancelled before session 1 with ₹1,000 from the plain refund door: ₹7,000 more, no operator row", async () => {
    const host = await seedHost();
    const shape = { ...SHAPE, delivered: 0 };
    const cls = await seedClassUnderWay(host, shape);
    const seat = await seatClassBuyer(cls, shape);
    await plainRefund(seat.paymentId, UNIT);

    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    expect(await refundedPaise(seat.paymentId)).toBe(SHAPE.price);
    expect(await operatorRows(seat.paymentId)).toBe(0);
  });
});

describe("a seat with an unrecorded refund while a lost dispute waits for the bank's figure", () => {
  it("₹8,000, 2 of 8 delivered, ₹500 refunded with no record, ₹7,500 lost with no figure yet: the host's cancel leaves it to a person and stamps nothing", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, SHAPE);
    const seat = await seatClassBuyer(cls, SHAPE);
    await plainRefund(seat.paymentId, 50_000);
    await prisma.dispute.create({
      data: {
        paymentId: seat.paymentId,
        amountPaise: BigInt(750_000),
        reason: "fraud",
        status: "LOST",
        disputeId: `disp_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });

    expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);

    expect(await markerOf(seat.paymentId)).toBeNull();
    expect(await operatorRows(seat.paymentId)).toBe(1);
    expect(await refundedPaise(seat.paymentId)).toBe(50_000);
  });
});

describe("a webinar seat with nothing else on the payment", () => {
  it("the host's cancel refunds it in full, as before", async () => {
    const webinar = await seedWebinar({ capacity: 10, price: 50_000 });
    const { payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });

    expect(
      (await hostCancels(webinar.host, webinar.appointmentId)).status,
    ).toBe(200);

    expect(await refundedPaise(payment.id)).toBe(50_000);
  });

  it("a ban of the host refunds it in full, as before", async () => {
    const webinar = await seedWebinar({ capacity: 10, price: 50_000 });
    const { payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });

    await banLearner(webinar.host.userId);

    expect(await refundedPaise(payment.id)).toBe(50_000);
  });
});
