/**
 * The partial-credit items on one payment are answered one return at a time, on real Postgres through the real
 * Refunds needs-a-person reader: a ₹6,000 credit seat of four ₹1,500 sessions with sessions 3 and 4 each queued for
 * a person's partial credit return, as the door that writes one item per missed session writes them.
 */
import { expect, it } from "vitest";
import "./harness-seat-leave-route.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay } from "./harness-class-series.vt";
import { freeIntentSeat } from "./harness-seat-leave-route.vt";

import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";

const PRICE = 600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

/** The credit seat and the class's four sessions. */
async function creditSeat() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: PRICE,
    sessions: 4,
    delivered: 2,
  });
  const seat = await freeIntentSeat(cls.appointmentId, PRICE, PRICE, 4);
  return { cls, paymentId: seat.paymentId };
}

type Seat = Awaited<ReturnType<typeof creditSeat>>;

/** The item a missed session's door writes for a person's partial credit return. */
const missedSession = (seat: Seat, index: number, hoursAgo: number) =>
  prisma.systemEvent.create({
    data: {
      category: "BOOKING",
      severity: "WARN",
      message: `Credit seat ${seat.paymentId} needs a partial credit return`,
      context: {
        paymentId: seat.paymentId,
        appointmentId: seat.cls.appointmentId,
        occurrenceId: seat.cls.occurrenceIds[index],
        sessionsTotal: 4,
        sessionsUnused: 1,
      },
      correlationId: `partial-credit:${seat.paymentId}`,
      createdAt: ago(hoursAgo),
    },
  });

/** An operator's return of one session's credit. */
const creditReturned = (seat: Seat, hoursAgo: number) =>
  prisma.refund.create({
    data: {
      paymentId: seat.paymentId,
      amountPaise: BigInt(0),
      status: "SUCCEEDED",
      refundId: `credits_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      metadata: {
        source: "free-credit-partial",
        sessions: 1,
        restoredPaise: PRICE / 4,
      },
      createdAt: ago(hoursAgo),
    },
  });

/** The occurrences of the payment's open partial-credit items. */
const openItems = async (paymentId: string) =>
  (await readRefundNeedsHuman())
    .filter((i) => i.paymentId === paymentId && i.kind === "credit")
    .map((i) => i.occurrenceId);

it("two sessions queued, one credit returned: the newer session is still listed; a second return clears it", async () => {
  const seat = await creditSeat();
  await missedSession(seat, 2, 5);
  await missedSession(seat, 3, 4);

  await creditReturned(seat, 3);
  expect(await openItems(seat.paymentId)).toEqual([seat.cls.occurrenceIds[3]]);

  await creditReturned(seat, 2);
  expect(await openItems(seat.paymentId)).toEqual([]);
});

it("one session queued: listed until its credit is returned, as before", async () => {
  const seat = await creditSeat();
  await missedSession(seat, 2, 5);
  expect(await openItems(seat.paymentId)).toEqual([seat.cls.occurrenceIds[2]]);

  await creditReturned(seat, 3);
  expect(await openItems(seat.paymentId)).toEqual([]);
});

it("a return older than an item does not answer it", async () => {
  const seat = await creditSeat();
  await creditReturned(seat, 6);
  await missedSession(seat, 2, 5);

  expect(await openItems(seat.paymentId)).toEqual([seat.cls.occurrenceIds[2]]);
});

it("an operator's no-credit-owed close answers every item on the payment written before it, not one written after", async () => {
  const seat = await creditSeat();
  await missedSession(seat, 2, 5);
  await missedSession(seat, 3, 4);
  await prisma.systemEvent.create({
    data: {
      category: "BOOKING",
      severity: "INFO",
      message: "No credit owed",
      context: { paymentId: seat.paymentId },
      correlationId: `partial-credit-closed:${seat.paymentId}`,
      createdAt: ago(3),
    },
  });
  expect(await openItems(seat.paymentId)).toEqual([]);

  await missedSession(seat, 3, 1);
  expect(await openItems(seat.paymentId)).toEqual([seat.cls.occurrenceIds[3]]);
});
