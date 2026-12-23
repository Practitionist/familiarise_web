/** Seeds for the class-seat door suites on the database tier: the ₹8,000 class with session 2 owed, and Ada, Ben and Cy's seats. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost } from "./harness";
import { seedSeatBuyer } from "./harness-seats";
import { seedClassUnderWay } from "./harness-class-series.vt";
import { sessionHeldDaysAgo } from "./harness-release-doors.vt";
import {
  readHostedClass,
  scheduleClassMakeUp,
} from "../../../lib/booking/class-sessions";

export const UNIT = 100_000;
export const DAY_MS = 24 * HOUR_MS;
export const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
export const ADA_SOLD = [2, 3, 4, 5, 6, 7, 8];
export const BEN_SOLD = [3, 4, 5, 6, 7, 8];

/** The class: session 1 held ten days ago, session 2 cancelled by the host the day before it was due, 3 to 8 ahead. */
export async function classWithSession2Owed() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 8 * UNIT,
    sessions: 8,
    delivered: 2,
  });
  const session2 = cls.occurrenceIds[1];
  // Hand-set: the host cancelled session 2, nine days ago, a day before it was due.
  await prisma.appointmentOccurrence.update({
    where: { id: session2 },
    data: { completionStatus: "CANCELLED", hostCancelledAt: daysAgo(9.5) },
  });
  return { host, ...cls, session2 };
}

export type Cls = Awaited<ReturnType<typeof classWithSession2Owed>>;

/** A card seat paid `joinedDaysAgo` back that stores `sold`, for a new buyer or `buyer`; an empty list is a seat stored before lists were. */
export async function paidSeat(
  cls: { appointmentId: string },
  amount: number,
  sold: number[],
  joinedDaysAgo = 8.5,
  buyer?: { userId: string },
) {
  buyer ??= await seedSeatBuyer();
  const joinedAt = daysAgo(joinedDaysAgo);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(amount),
      originalAmountPaise: BigInt(amount),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: cls.appointmentId,
      isMockPayment: true,
      createdAt: joinedAt,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(amount) }] },
    },
  });
  const seat = await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      sessionsPurchased: sold.length || 8,
      sessionsSold: sold,
      createdAt: joinedAt,
      holdStartedAt: joinedAt,
    },
  });
  return { userId: buyer.userId, paymentId: payment.id, seatId: seat.id };
}

/** Ada, Ben and Cy on the class. */
export const seatsOn = async (cls: Cls) => ({
  ada: await paidSeat(cls, 7 * UNIT, ADA_SOLD),
  ben: await paidSeat(cls, 6 * UNIT, BEN_SOLD),
  cy: await paidSeat(cls, 8 * UNIT, [], 20),
});

/**
 * Session 2's make-up, held `ago` days back in a short early-hours window. A class with a seat that stores no list
 * keeps its sessions from every incident walk, so such a class holds its make-up on a day no other walk covers (7).
 */
export async function makeUpHeld(cls: Cls, ago = 5) {
  const row = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: cls.appointmentId,
      ordinal: 2,
      startsAt: daysAgo(ago),
      endsAt: new Date(daysAgo(ago).getTime() + HOUR_MS),
      isTentative: false,
      expertProfileId: cls.host.expertProfileId,
      completionStatus: "SCHEDULED",
    },
  });
  const startsAt = await sessionHeldDaysAgo(row.id, ago);
  const { endsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: row.id },
    select: { endsAt: true },
  });
  return { id: row.id, startsAt, endsAt };
}

/** Session 2's make-up, scheduled two days ahead through the host's own door. */
export async function makeUpAhead(cls: Cls) {
  const hosted = await readHostedClass(cls.appointmentId);
  if (!hosted.found) throw new Error("class not found");
  await scheduleClassMakeUp(hosted, cls.session2, futureAt(2, 9));
  return prisma.appointmentOccurrence.findFirstOrThrow({
    where: {
      appointmentId: cls.appointmentId,
      ordinal: 2,
      completionStatus: "SCHEDULED",
    },
    select: { id: true },
  });
}

/** The ops items written for a seat that stores no list. */
export const itemsFor = (seatId: string) =>
  prisma.systemEvent.count({
    where: { correlationId: `seat-sessions-unknown:${seatId}` },
  });
