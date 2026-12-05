/**
 * A learner's own seat leave (and class exit) commits only the terms the leave
 * dialog showed. Through the real participant DELETE on real Postgres:
 *  - terms that changed between the preview and the commit (a notice tier the
 *    clock crossed, a refund another door made, a capture that landed) answer
 *    409 with the current terms, and nothing is written: the seat, the refund
 *    marker, the seat access intent, the history row and the waitlist notice;
 *  - a paid leave confirming nothing is refused with the current terms;
 *  - matching terms release the seat with exactly the quoted refund;
 *  - a free seat leaves without a quote.
 */
import "./harness-seat-leave-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { readRefundQuoteChanged } from "../../../lib/appointments/cancel-requote";
import { freezeDateAt } from "../../fixtures/frozen-date";
import { seedUser } from "../seed";
import { HOUR_MS, seedHost } from "./harness";
import {
  CLASS_UNDER_WAY,
  seatClassBuyer,
  seedClassUnderWay,
  type ClassShape,
} from "./harness-class-series";
import { refundOnRows, refundOnRowsEachTest } from "./harness-refunds";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  DAY_MS,
  leaveSeat as leave,
  releaseWrites as written,
  type SeatRef as Seat,
} from "./harness-seat-leave-route";
import { seedHeldSeat, seedSeatBuyer, seedWebinar } from "./harness-seats";

refundOnRowsEachTest();
afterEach(() => jest.useRealTimers());

/** A learner waiting for a seat on the event; a released seat notifies them. */
async function seedWaiter(
  appointmentId: string,
  planKind: "WEBINAR" | "CLASS",
) {
  const { userId } = await seedUser("CONSULTEE");
  return prisma.appointmentWaitlist.create({
    data: { appointmentId, userId, planKind, planId: "db-tier-plan" },
    select: { id: true },
  });
}
const waiterStatus = async (id: string) =>
  (await prisma.appointmentWaitlist.findUniqueOrThrow({ where: { id } }))
    .status;

describe("a webinar seat", () => {
  async function paidSeat() {
    const webinar = await seedWebinar({ capacity: 1 });
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
    });
    const waiter = await seedWaiter(webinar.appointmentId, "WEBINAR");
    const seat: Seat = {
      kind: "webinar",
      eventId: webinar.webinarId,
      userId: buyer.userId,
    };
    return { webinar, seat, payment, waiter };
  }

  it("a refund another door made since the preview answers 409 with the balance left; the new terms then commit", async () => {
    const { webinar, seat, payment, waiter } = await paidSeat();
    const shown = await shownSeatTerms(seat);
    expect(shown).toEqual({
      expectedRefundPaise: 50_000,
      expectedCreditRestoresInFull: false,
      expectedPaid: true,
      expectedSupportDecides: false,
    });
    await refundOnRows({ paymentId: payment.id, amountPaise: 10_000 });

    const refused = await leave(seat, shown);

    expect(refused.status).toBe(409);
    expect(readRefundQuoteChanged(refused.body)).toEqual({
      code: "REFUND_QUOTE_CHANGED",
      refundPaise: 40_000,
      refundPct: 80,
      creditRestoresInFull: false,
    });
    expect(
      await written(webinar.appointmentId, seat.userId, payment.id),
    ).toEqual({
      seat: "CONFIRMED",
      seatHistory: 0,
      refundOwedKey: null,
      accessIntents: 0,
      refunded: 10_000,
    });
    expect(await waiterStatus(waiter.id)).toBe("WAITING");

    const committed = await leave(seat, {
      ...shown,
      expectedRefundPaise: 40_000,
    });

    expect(committed.status).toBe(200);
    expect(
      await written(webinar.appointmentId, seat.userId, payment.id),
    ).toEqual({
      seat: "CANCELLED",
      seatHistory: 1,
      refundOwedKey: null,
      accessIntents: 1,
      refunded: 50_000,
    });
    expect(await waiterStatus(waiter.id)).toBe("NOTIFIED");
  });

  it("a paid leave that confirms nothing is refused with the current terms", async () => {
    const { webinar, seat, payment, waiter } = await paidSeat();

    const refused = await leave(seat);

    expect(refused).toEqual({
      status: 409,
      body: {
        error: "Check the refund for leaving this seat, then confirm again.",
        code: "REFUND_QUOTE_REQUIRED",
        refundPaise: 50_000,
        refundPct: 100,
        creditRestoresInFull: false,
        paid: true,
        supportDecides: false,
      },
    });
    expect(
      await written(webinar.appointmentId, seat.userId, payment.id),
    ).toEqual({
      seat: "CONFIRMED",
      seatHistory: 0,
      refundOwedKey: null,
      accessIntents: 0,
      refunded: 0,
    });
    expect(await waiterStatus(waiter.id)).toBe("WAITING");
  });

  it("the clock crossing into the refund window refuses the shown full refund", async () => {
    const { webinar, seat, payment, waiter } = await paidSeat();
    const shown = await shownSeatTerms(seat);
    expect(shown.expectedRefundPaise).toBe(50_000);
    freezeDateAt(
      new Date(webinar.startsAt.getTime() - 12 * HOUR_MS).toISOString(),
    );

    const refused = await leave(seat, shown);

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "REFUND_WINDOW_CLOSED" });
    expect(
      await written(webinar.appointmentId, seat.userId, payment.id),
    ).toEqual({
      seat: "CONFIRMED",
      seatHistory: 0,
      refundOwedKey: null,
      accessIntents: 0,
      refunded: 0,
    });
    expect(await waiterStatus(waiter.id)).toBe("WAITING");
  });

  it("a capture that landed under an unpaid preview answers 409 saying the seat is paid now", async () => {
    const webinar = await seedWebinar({ capacity: 1 });
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status: "PENDING",
      expiresAt: new Date(Date.now() + HOUR_MS),
    });
    const seat: Seat = {
      kind: "webinar",
      eventId: webinar.webinarId,
      userId: buyer.userId,
    };
    const shown = await shownSeatTerms(seat);
    expect(shown).toEqual({
      expectedRefundPaise: 0,
      expectedCreditRestoresInFull: false,
      expectedPaid: false,
      expectedSupportDecides: false,
    });
    // The capture commits between the preview and the click.
    await prisma.payment.update({
      where: { id: payment.id },
      data: { paymentStatus: "SUCCEEDED" },
    });
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
      data: { status: "CONFIRMED" },
    });

    const refused = await leave(seat, shown);

    expect(refused).toEqual({
      status: 409,
      body: {
        error:
          "Your payment just went through. Review the refund before you leave.",
        code: "REFUND_QUOTE_CHANGED",
        refundPaise: 50_000,
        refundPct: 100,
        creditRestoresInFull: false,
        paid: true,
        supportDecides: false,
      },
    });
    expect(
      await written(webinar.appointmentId, seat.userId, payment.id),
    ).toEqual({
      seat: "CONFIRMED",
      seatHistory: 0,
      refundOwedKey: null,
      accessIntents: 0,
      refunded: 0,
    });
  });

  it("a free seat leaves without a quote", async () => {
    const webinar = await seedWebinar({ capacity: 1, price: 0 });
    const buyer = await seedSeatBuyer();
    const payment = await prisma.payment.create({
      data: {
        amount: BigInt(0),
        originalAmount: BigInt(0),
        paymentMethod: "free",
        paymentIntent: `free_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: buyer.userId,
        appointmentId: webinar.appointmentId,
      },
    });
    await prisma.appointmentParticipant.create({
      data: {
        appointmentId: webinar.appointmentId,
        userId: buyer.userId,
        role: "CONSULTEE",
        status: "CONFIRMED",
        paymentId: payment.id,
      },
    });

    const left = await leave({
      kind: "webinar",
      eventId: webinar.webinarId,
      userId: buyer.userId,
    });

    expect(left.status).toBe(200);
    expect(
      await written(webinar.appointmentId, buyer.userId, payment.id),
    ).toEqual({
      seat: "CANCELLED",
      seatHistory: 1,
      refundOwedKey: null,
      accessIntents: 1,
      refunded: 0,
    });
  });
});

describe("a class seat under way", () => {
  /** Eight sessions at ₹1,000, one held: seven remain, the first three days out. */
  const EIGHT: ClassShape = { price: 800_000, sessions: 8, delivered: 1 };

  it("a session crossing a notice tier answers 409 with the smaller refund; the new terms then commit exactly that", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, EIGHT);
    const buyer = await seatClassBuyer(cls, EIGHT);
    const waiter = await seedWaiter(cls.appointmentId, "CLASS");
    const seat: Seat = {
      kind: "class",
      eventId: cls.classId,
      userId: buyer.userId,
    };
    const shown = await shownSeatTerms(seat);
    expect(shown).toEqual({
      expectedRefundPaise: 700_000,
      expectedCreditRestoresInFull: false,
      expectedPaid: true,
      expectedSupportDecides: false,
    });
    const next = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: cls.occurrenceIds[1] },
    });
    // Twelve hours before the next session: inside the 24 h tier, at 50 %.
    freezeDateAt(
      new Date(next.startsAt.getTime() - 12 * HOUR_MS).toISOString(),
    );

    const refused = await leave(seat, shown);

    expect(refused.status).toBe(409);
    expect(readRefundQuoteChanged(refused.body)).toEqual({
      code: "REFUND_QUOTE_CHANGED",
      refundPaise: 650_000,
      refundPct: 81.25,
      creditRestoresInFull: false,
    });
    expect(
      await written(cls.appointmentId, seat.userId, buyer.paymentId),
    ).toEqual({
      seat: "CONFIRMED",
      seatHistory: 0,
      refundOwedKey: null,
      accessIntents: 0,
      refunded: 0,
    });
    expect(await waiterStatus(waiter.id)).toBe("WAITING");

    const committed = await leave(seat, {
      ...shown,
      expectedRefundPaise: 650_000,
    });

    expect(committed.status).toBe(200);
    expect(
      await written(cls.appointmentId, seat.userId, buyer.paymentId),
    ).toEqual({
      seat: "CANCELLED",
      seatHistory: 1,
      refundOwedKey: null,
      accessIntents: 1,
      refunded: 650_000,
    });
  });

  it("the exit right (mode=exit) is bound too: a session starting since the preview answers 409, the new terms commit", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
    const buyer = await seatClassBuyer(cls, CLASS_UNDER_WAY);
    // Three upcoming sessions voided as host-absent in the last three days: the exit right.
    const voided = cls.occurrenceIds.slice(3, 6);
    for (const [i, id] of voided.entries()) {
      await prisma.appointmentOccurrence.update({
        where: { id },
        data: {
          completionStatus: "VOIDED",
          voidedAt: new Date(Date.now() - (i + 1) * DAY_MS),
          outcome: "HOST_ABSENT",
          outcomeConfirmedAt: new Date(),
        },
      });
    }
    const seat = {
      kind: "class" as const,
      eventId: cls.classId,
      userId: buyer.userId,
    };
    const shown = await shownSeatTerms({ ...seat, exit: true });
    expect(shown).toEqual({
      expectedRefundPaise: 7_000,
      expectedCreditRestoresInFull: false,
      expectedPaid: true,
      expectedSupportDecides: false,
    });
    const next = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: cls.occurrenceIds[6] },
    });
    // Half an hour into the next live session, which the exit no longer refunds.
    freezeDateAt(new Date(next.startsAt.getTime() + HOUR_MS / 2).toISOString());

    const refused = await leave(seat, shown, true);

    expect(refused.status).toBe(409);
    expect(readRefundQuoteChanged(refused.body)).toEqual({
      code: "REFUND_QUOTE_CHANGED",
      refundPaise: 6_000,
      refundPct: 60,
      creditRestoresInFull: false,
    });
    expect(
      await written(cls.appointmentId, seat.userId, buyer.paymentId),
    ).toEqual({
      seat: "CONFIRMED",
      seatHistory: 0,
      refundOwedKey: null,
      accessIntents: 0,
      refunded: 0,
    });

    const committed = await leave(
      seat,
      { ...shown, expectedRefundPaise: 6_000 },
      true,
    );

    expect(committed.status).toBe(200);
    expect(
      await written(cls.appointmentId, seat.userId, buyer.paymentId),
    ).toEqual({
      seat: "CANCELLED",
      seatHistory: 1,
      refundOwedKey: null,
      accessIntents: 1,
      refunded: 6_000,
    });
  });
});
