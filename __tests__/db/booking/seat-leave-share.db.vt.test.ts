/**
 * A learner's leave from a class under way is sized through the released-seat
 * share: the leave's notice price of the sessions it gives up, less everything
 * recorded as owed or paid for those sessions, capped at the balance; and when
 * a refund on the payment does not record what it paid for, nothing is sent
 * automatically and one operator item is written. The preview says so first,
 * and the leave confirms it. Real route, real Postgres.
 *
 * The seat: ₹8,000 for eight ₹1,000 sessions, two delivered, the other six more
 * than a day out, so every one is quoted in full.
 */
import { afterEach, expect, it, vi } from "vitest";
import "./harness-seat-leave-route.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { incidentRefundKey } from "../../../lib/booking/incident-keys";
import { freezeDateAt } from "../../fixtures/frozen-date.vt";
import {
  EIGHT_SESSIONS_TWO_HELD,
  operatorRows as operatorItems,
  paidClassSeat,
} from "./harness-release-doors.vt";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds.vt";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  handRefundRecordedAs,
  leaveSeat,
  seatAfter,
} from "./harness-seat-leave-route.vt";

refundOnRowsEachTest();
afterEach(() => vi.useRealTimers());

async function seatUnderWay() {
  const { cls, seat } = await paidClassSeat(EIGHT_SESSIONS_TWO_HELD);
  return { cls, buyer: seat, session3: cls.occurrenceIds[2] };
}

/** The learner's leave of their class seat; answers the status. */
const leave = async (classId: string, userId: string, body: unknown) =>
  (await leaveSeat({ kind: "class", eventId: classId, userId }, body)).status;

const seatStatus = async (appointmentId: string, userId: string) =>
  (await seatAfter(appointmentId, userId)).status;

/** A refund the operator sent by hand, recorded as settling one session's owed refund. */
const recordedHandRefund = (paymentId: string, sessionId: string) =>
  handRefundRecordedAs(paymentId, `occ:${sessionId}:pay:${paymentId}`, 100_000);

it("A: session 3 already refunded under its own key — the leave refunds ₹5,000, ₹6,000 in all", async () => {
  const { cls, buyer, session3 } = await seatUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 100_000,
    dedupeKey: `occ:${session3}:pay:${buyer.paymentId}`,
  });
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown).toEqual({
    expectedRefundPaise: 500_000,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: false,
  });

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CANCELLED");
  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  expect(await operatorItems(buyer.paymentId)).toBe(0);
});

it("session 2 was held after its share went back: the leave refunds the six others in full, ₹7,000 in all", async () => {
  const { cls, buyer } = await seatUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 100_000,
    dedupeKey: `occ:${cls.occurrenceIds[1]}:pay:${buyer.paymentId}`,
  });
  const shown = await shownSeatTerms({
    kind: "class",
    eventId: cls.classId,
    userId: buyer.userId,
  });
  expect(shown.expectedRefundPaise).toBe(600_000);

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(700_000);
});

it("A, settled by hand: a recorded ₹1,000 hand refund for session 3 counts once — ₹5,000, ₹6,000 in all", async () => {
  const { cls, buyer, session3 } = await seatUnderWay();
  await recordedHandRefund(buyer.paymentId, session3);
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(500_000);

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  expect(await operatorItems(buyer.paymentId)).toBe(0);
});

it("B: an unrecorded ₹2,000 hand refund — the preview says support decides, the leave releases the seat, sends nothing and writes one operator item", async () => {
  const { cls, buyer } = await seatUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 200_000,
    dedupeKey: `ops:${randomUUID()}`,
  });
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown).toEqual({
    expectedRefundPaise: 0,
    expectedCreditRestoresInFull: false,
    expectedPaid: true,
    expectedSupportDecides: true,
  });

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CANCELLED");
  expect(await refundedPaise(buyer.paymentId)).toBe(200_000);
  expect(await operatorItems(buyer.paymentId)).toBe(1);
  expect(
    (
      await prisma.payment.findUniqueOrThrow({
        where: { id: buyer.paymentId },
        select: { refundOwedKey: true },
      })
    ).refundOwedKey,
  ).toBeNull();
});

it("B, confirming an amount instead: the leave is refused with support's terms and nothing is written", async () => {
  const { cls, buyer } = await seatUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 200_000,
    dedupeKey: `ops:${randomUUID()}`,
  });

  expect(
    await leave(cls.classId, buyer.userId, {
      expectedRefundPaise: 600_000,
      expectedCreditRestoresInFull: false,
      expectedPaid: true,
    }),
  ).toBe(409);

  expect(await seatStatus(cls.appointmentId, buyer.userId)).toBe("CONFIRMED");
  expect(await refundedPaise(buyer.paymentId)).toBe(200_000);
  expect(await operatorItems(buyer.paymentId)).toBe(0);
});

it("an incident refund for a past voided session is a separate obligation: the leave still refunds ₹6,000, ₹7,000 in all", async () => {
  const { cls, buyer } = await seatUnderWay();
  const session2 = cls.occurrenceIds[1];
  const voidedAt = new Date(Date.now() - 8 * 24 * 3_600_000);
  await prisma.appointmentOccurrence.update({
    where: { id: session2 },
    data: {
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: voidedAt,
      outcomeConfirmedAt: voidedAt,
      voidedAt,
      seatsSettledAt: voidedAt,
    },
  });
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 100_000,
    dedupeKey: incidentRefundKey(randomUUID(), session2, buyer.userId),
  });
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(600_000);

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(700_000);
});

it("the learner's own leave keeps its notice tiers: the next session 12 hours away at 50 %, ₹5,500", async () => {
  const { cls, buyer, session3 } = await seatUnderWay();
  const next = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: session3 },
    select: { startsAt: true },
  });
  freezeDateAt(
    new Date(next.startsAt.getTime() - 12 * 3_600_000).toISOString(),
  );
  const seat = {
    kind: "class" as const,
    eventId: cls.classId,
    userId: buyer.userId,
  };
  const shown = await shownSeatTerms(seat);
  expect(shown.expectedRefundPaise).toBe(550_000);

  expect(await leave(cls.classId, buyer.userId, shown)).toBe(200);

  expect(await refundedPaise(buyer.paymentId)).toBe(550_000);
});
