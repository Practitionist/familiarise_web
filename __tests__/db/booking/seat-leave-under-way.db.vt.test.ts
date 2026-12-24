/**
 * A learner who leaves during a session forfeits it, so the leave and the
 * released-seat share must agree that a session is delivered once it is under
 * way. An 8-session class, session 1 under way (the clock half an hour into
 * it), nothing ended yet. Real participant DELETE, real Postgres.
 *  - A seat paid with credits cannot get credits back for part of the class
 *    automatically: the leave is left to a person, one `partial-credit` item is
 *    written, and no credits are restored.
 *  - A ₹8,000 seat with an earlier ₹2,000 refund that records no purpose is left
 *    to a person, as it is once session 1 has ended.
 */
import { afterEach, expect, it, vi } from "vitest";
import "./harness-seat-leave-route.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay, type ClassShape } from "./harness-class-series.vt";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds.vt";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  atClock,
  itemsUnder,
  leaveSeat,
  leftForAPerson,
  seatPaidWith,
  startOf,
  type SeatRef,
} from "./harness-seat-leave-route.vt";

refundOnRowsEachTest();
afterEach(() => vi.useRealTimers());

const NONE_DELIVERED: ClassShape = {
  price: 800_000,
  sessions: 8,
  delivered: 0,
};

/** An 8-session class with nothing delivered, a seat on it paid with `payment`, and the clock half an hour into session 1. */
async function seatDuringSession1(payment: {
  amount: number;
  paymentIntent: string;
}) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, NONE_DELIVERED);
  const paid = await seatPaidWith(cls.appointmentId, {
    ...payment,
    originalAmount: 800_000,
    // A credit seat spent its whole list price in referral credit.
    creditPaise: payment.amount === 0 ? 800_000 : 0,
    sessionsPurchased: 8,
  });
  const seat: SeatRef = {
    kind: "class",
    eventId: cls.classId,
    userId: paid.userId,
  };
  const session1 = await startOf(cls.occurrenceIds[0]);
  return { seat, paymentId: paid.paymentId, session1 };
}

it("a seat paid with credits that leaves during session 1 is left to a person: one partial-credit item, no credits restored", async () => {
  const { seat, paymentId, session1 } = await seatDuringSession1({
    amount: 0,
    paymentIntent: `free_${randomUUID()}`,
  });
  atClock(session1.getTime() + HOUR_MS / 2);
  const shown = await shownSeatTerms(seat);
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: true,
  });

  expect((await leaveSeat(seat, shown)).status).toBe(200);

  expect(await itemsUnder(`partial-credit:${paymentId}`)).toBe(1);
  expect((await leftForAPerson(paymentId)).refundCalls).toBe(0);
  expect(
    (
      await prisma.payment.findUniqueOrThrow({
        where: { id: paymentId },
        select: { refundOwedKey: true },
      })
    ).refundOwedKey,
  ).toBeNull();
});

it("a ₹8,000 seat with an unrecorded ₹2,000 refund that leaves during session 1 is left to a person: nothing sent, ₹2,000 in all", async () => {
  const { seat, paymentId, session1 } = await seatDuringSession1({
    amount: 800_000,
    paymentIntent: `order_dbtier_${randomUUID()}`,
  });
  await refundOnRows({
    paymentId,
    amountPaise: 200_000,
    dedupeKey: `admin-refund:${randomUUID()}`,
  });
  atClock(session1.getTime() + HOUR_MS / 2);
  const shown = await shownSeatTerms(seat);
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: true,
  });

  expect((await leaveSeat(seat, shown)).status).toBe(200);

  expect(await refundedPaise(paymentId)).toBe(200_000);
  expect(await itemsUnder(`seat-share-unrecorded:${paymentId}`)).toBe(1);
});
