/**
 * An organiser's no-fault removal from a class already under way refunds the
 * seat's undelivered share through the released-seat share and its guard:
 * every session not delivered at the removal instant in full (a session under
 * way counts as not delivered), less what is recorded as owed or paid for
 * them, capped at the balance. A webinar, or a class with nothing delivered,
 * keeps the balance. Real organiser route, real Postgres.
 *
 * The class seat: ₹8,000 for eight ₹1,000 sessions, two delivered.
 */
import { afterEach, expect, it, vi } from "vitest";
import "./harness-seat-leave-route.vt";
import { randomUUID } from "node:crypto";
import { seedHost, type SeededHost } from "./harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
  type ClassShape,
} from "./harness-class-series.vt";
import { operatorRows as operatorItems } from "./harness-release-doors.vt";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds.vt";
import {
  asHost,
  atClock,
  freeIntentSeat,
  handRefundRecordedAs,
  itemsUnder,
  leftForAPerson,
  seatAfter,
  sendSeatDelete,
  startOf,
  waitOnAppointmentLockAcross,
} from "./harness-seat-leave-route.vt";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

refundOnRowsEachTest();
afterEach(() => vi.useRealTimers());

const EIGHT: ClassShape = { price: 800_000, sessions: 8, delivered: 2 };

/** The host removes `userId` from the roster: no body, as the roster sends it. */
const remove = (
  host: SeededHost,
  kind: "webinar" | "class",
  eventId: string,
  userId: string,
) => sendSeatDelete(asHost(host), { kind, eventId, userId });

async function classUnderWay(shape: ClassShape = EIGHT) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, shape);
  const buyer = await seatClassBuyer(cls, shape);
  return { host, cls, buyer };
}

it("a class under way: the removal refunds the six undelivered sessions, ₹6,000", async () => {
  const { host, cls, buyer } = await classUnderWay();

  const removed = await remove(host, "class", cls.classId, buyer.userId);

  expect(removed.status).toBe(200);
  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
  expect(await seatAfter(cls.appointmentId, buyer.userId)).toEqual({
    status: "CANCELLED",
    blocked: true,
  });
});

it("a recorded ₹1,000 hand settlement for session 3 counts once: ₹5,000 more, ₹6,000 in all", async () => {
  const { host, cls, buyer } = await classUnderWay();
  await handRefundRecordedAs(
    buyer.paymentId,
    `occ:${cls.occurrenceIds[2]}:pay:${buyer.paymentId}`,
    100_000,
  );

  expect((await remove(host, "class", cls.classId, buyer.userId)).status).toBe(
    200,
  );

  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
});

it("a held session whose share already went back never pays for the others: ₹6,000 more, ₹7,000 in all", async () => {
  const { host, cls, buyer } = await classUnderWay();
  await handRefundRecordedAs(
    buyer.paymentId,
    `occ:${cls.occurrenceIds[1]}:pay:${buyer.paymentId}`,
    100_000,
  );

  await remove(host, "class", cls.classId, buyer.userId);

  expect(await refundedPaise(buyer.paymentId)).toBe(700_000);
});

it("₹2,000 that records no purpose: nothing is sent, one operator item, the seat is released and blocked", async () => {
  const { host, cls, buyer } = await classUnderWay();
  await refundOnRows({
    paymentId: buyer.paymentId,
    amountPaise: 200_000,
    dedupeKey: `ops:${randomUUID()}`,
  });

  const removed = await remove(host, "class", cls.classId, buyer.userId);

  expect(removed).toEqual({
    status: 200,
    body: { removed: true, refund: null, supportReason: "UNRECORDED_REFUND" },
  });
  expect(await refundedPaise(buyer.paymentId)).toBe(200_000);
  expect(await operatorItems(buyer.paymentId)).toBe(1);
  expect(await seatAfter(cls.appointmentId, buyer.userId)).toEqual({
    status: "CANCELLED",
    blocked: true,
  });
});

it("a class with nothing delivered keeps the balance: ₹8,000", async () => {
  const { host, cls, buyer } = await classUnderWay({
    price: 800_000,
    sessions: 8,
    delivered: 0,
  });

  expect((await remove(host, "class", cls.classId, buyer.userId)).status).toBe(
    200,
  );

  expect(await refundedPaise(buyer.paymentId)).toBe(800_000);
});

it("a webinar keeps the balance: ₹500", async () => {
  const webinar = await seedWebinar({ capacity: 2 });
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });

  const removed = await remove(
    webinar.host,
    "webinar",
    webinar.webinarId,
    buyer.userId,
  );

  expect(removed.status).toBe(200);
  expect(await refundedPaise(payment.id)).toBe(50_000);
});

it("a removal that waits on the lock across session 3's start still refunds it: a session under way is not delivered, ₹6,000", async () => {
  const { host, cls, buyer } = await classUnderWay();
  const session3 = await startOf(cls.occurrenceIds[2]);
  atClock(session3.getTime() - 30_000);

  const removed = await waitOnAppointmentLockAcross(
    cls.appointmentId,
    new Date(session3.getTime() + 30_000),
    () => remove(host, "class", cls.classId, buyer.userId),
  );

  expect(removed.status).toBe(200);
  expect(await refundedPaise(buyer.paymentId)).toBe(600_000);
});

it("a seat paid with credits removed from a class under way is returned by a person: the answer says credits, one partial-credit item, nothing restored", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, EIGHT);
  const seat = await freeIntentSeat(cls.appointmentId, 800_000, 800_000, 8);
  const buyer = { userId: seat.userId };
  const payment = { id: seat.paymentId };

  const removed = await remove(host, "class", cls.classId, buyer.userId);

  expect(removed).toEqual({
    status: 200,
    body: { removed: true, refund: null, supportReason: "PARTIAL_CREDIT" },
  });
  expect(await itemsUnder(`partial-credit:${payment.id}`)).toBe(1);
  expect((await leftForAPerson(payment.id)).refundCalls).toBe(0);
});
