/** Seeds and steps for the seat-release suites on the database tier: a paid class seat, the operator's refund doors, the admin whole-event door, class end, a platform incident and a conduct removal that lapses. */
import { expect, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import * as bookingRefund from "../../../lib/payments/operations/booking-refund";
import { POST as adminRefund } from "../../../app/api/admin/refunds/route";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { enumerateIncident } from "../../../lib/booking/platform-incidents";
import { trackIncident } from "./harness-incident";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { sweepConductRemovalDeadlines } from "../../../lib/support/conduct-removal-case";
import {
  occurrenceRefundKey,
  readHostedClass,
} from "../../../lib/booking/class-sessions";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
  settleOwedByHand,
  stampOwedOrHeld,
} from "../../../lib/payments/operations/refund-owed";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import { SEAT_SHARE_UNRECORDED_PREFIX } from "../../../lib/payments/operations/refund-purpose";
import { futureAt, HOUR_MS, seedHost, type SeededHost } from "./harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
  type ClassShape,
} from "./harness-class-series";

const DAY_MS = 24 * HOUR_MS;

/** ₹8,000 a seat, eight ₹1,000 sessions, two delivered. */
export const EIGHT_SESSIONS_TWO_HELD: ClassShape = {
  price: 800_000,
  sessions: 8,
  delivered: 2,
};

type SeededClass = Awaited<ReturnType<typeof seedClassUnderWay>>;
type Seat = { userId: string; paymentId: string };

/** A host's class under way and one buyer's paid seat on it. */
export async function paidClassSeat(shape: ClassShape) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, shape);
  const seat = await seatClassBuyer(cls, shape);
  return { host, cls, seat };
}

/** The host publishes 09:00 to 12:00 UTC twenty days ahead, and nothing else; with the class as its host doors take it. */
export async function openTwentyDaysAhead(
  host: SeededHost,
  cls: { appointmentId: string },
) {
  const startsAt = await publishTwentyDaysAhead(host);
  const hosted = await readHostedClass(cls.appointmentId);
  if (!hosted.found) throw new Error("class not seeded");
  return { hosted, startsAt };
}

/** The host's only published hours: 09:00 to noon UTC, twenty days ahead. Answers when they start. */
export async function publishTwentyDaysAhead(host: SeededHost) {
  const startsAt = futureAt(20, 9);
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { scheduleType: "CUSTOM" },
  });
  await prisma.availabilityWindowCustom.create({
    data: {
      expertProfileId: host.expertProfileId,
      startsAt,
      endsAt: futureAt(20, 12),
    },
  });
  return startsAt;
}

/** The plain refund door: money out with no record of what it paid for. */
export const plainRefund = (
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

/** The operator's refund door with its record: a hand refund that settles the payment's owed marker first; answers what it settled. */
export const handRefundSettlingOwed = (paymentId: string, handPaise: number) =>
  prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
    });
    const settled = await settleOwedByHand(tx, paymentId, {
      kind: "amount",
      handPaise,
      refundableBeforePaise: refundableBalancePaise(
        Number(payment.amountPaise),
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
    return settled;
  });

/** An obligation of `amountPaise` owed on the payment under `key`, or held behind the marker already there. */
export const owedUnder = (
  paymentId: string,
  amountPaise: number,
  key: string,
) =>
  prisma.$transaction((tx) =>
    stampOwedOrHeld(tx, { paymentId, amountPaise, key, reason: "owed" }),
  );

/** The host cancelled the session at `index` and its ₹1,000 is owed under the session's own key. */
export async function sessionCancelledAndOwed(
  cls: SeededClass,
  seat: Seat,
  index: number,
  unitPaise: number,
) {
  const occurrenceId = cls.occurrenceIds[index];
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
  });
  await owedUnder(
    seat.paymentId,
    unitPaise,
    occurrenceRefundKey(occurrenceId, seat.paymentId),
  );
}

/** Rows a parked seat left for a person on the Refunds queue. */
export const operatorRows = (paymentId: string) =>
  prisma.systemEvent.count({
    where: { correlationId: `${SEAT_SHARE_UNRECORDED_PREFIX}${paymentId}` },
  });

/** The key of the refund the payment still owes, or null. */
export const owedKeyOf = async (paymentId: string) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { refundOwedKey: true },
    })
  ).refundOwedKey;

/** Refund amounts on the payment under keys starting `prefix`. */
export const refundsUnder = async (paymentId: string, prefix: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, dedupeKey: { startsWith: prefix } },
      select: { amountPaise: true },
    })
  ).map((r) => Number(r.amountPaise));

/** The admin whole-event refund, as the Ops panel sends it; it answers 200. */
export async function adminRefundsEvent(
  body: { classId: string } | { webinarId: string },
) {
  const res = await adminRefund(
    new NextRequest("https://x.test/api/admin/refunds", {
      method: "POST",
      headers: { "Idempotency-Key": `event-${randomUUID()}` },
      body: JSON.stringify({
        ...body,
        reason: "the class was a poor fit",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(200);
}

/** The gateway refuses the next refund drive once, so its owed marker stays on the payment. */
export function nextRefundDriveFails() {
  const door = bookingRefund as unknown as { refundBookingPayment: Mock };
  door.refundBookingPayment.mockImplementationOnce(async () => {
    throw new Error("gateway unavailable");
  });
}

/** The next `count` sessions are held: moved into the past and completed. */
export async function holdNextSessions(appointmentId: string, count: number) {
  const next = await prisma.appointmentOccurrence.findMany({
    where: { appointmentId, completionStatus: "SCHEDULED" },
    orderBy: { startsAt: "asc" },
    take: count,
  });
  for (const [i, o] of next.entries()) {
    const startsAt = new Date(Date.now() - (count + 1 - i) * DAY_MS);
    await prisma.appointmentOccurrence.update({
      where: { id: o.id },
      data: {
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        completionStatus: "COMPLETED",
      },
    });
  }
}

/** The next `held` sessions held and the rest never scheduled; the class-end sweep completes the class and its owed refund is driven. */
export async function classEndsAfter(
  cls: { classId: string; appointmentId: string },
  held: number,
  paymentId: string,
) {
  await holdNextSessions(cls.appointmentId, held);
  await prisma.appointmentOccurrence.deleteMany({
    where: { appointmentId: cls.appointmentId, completionStatus: "SCHEDULED" },
  });
  await autoCompleteAppointments({ startedAt: Date.now() });
  const done = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
    select: { status: true },
  });
  expect(done.status).toBe("COMPLETED");
  const marker = markerFromRow(
    await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: REFUND_OWED_SELECT,
    }),
  );
  if (marker) await driveRefundOwed(marker);
}

/** The session, a few minutes long in a random early-hours window `daysAgo` back so no other suite's incident overlaps it, held. */
export async function sessionHeldDaysAgo(
  occurrenceId: string,
  daysAgo: number,
) {
  const startsAt = new Date(Date.now() - daysAgo * DAY_MS);
  startsAt.setUTCHours(
    3,
    Math.floor(Math.random() * 55),
    Math.floor(Math.random() * 60),
  );
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      startsAt,
      endsAt: new Date(startsAt.getTime() + 3 * 60_000),
      completionStatus: "COMPLETED",
    },
  });
  return startsAt;
}

/** Declares a platform incident over [from, to] and walks it as a run two hours later would; the walk can be run again. */
export async function declareIncident(from: Date, to: Date, userId: string) {
  const incident = await prisma.platformIncident.create({
    data: {
      startsAt: from,
      endsAt: to,
      reason: `db tier ${randomUUID()}`,
      declaredByUserId: userId,
    },
  });
  trackIncident(incident.id);
  const failures: unknown[] = [];
  const walk = () =>
    enumerateIncident(
      incident,
      {
        limit: 10,
        pastDeadline: () => false,
        now: new Date(Date.now() + 2 * HOUR_MS),
      },
      {
        voided: 0,
        remediesCreated: 0,
        failed: (_id, error) => failures.push(error),
      },
    );
  expect(await walk()).toBe(true);
  expect(failures).toEqual([]);
  return { incidentId: incident.id, walk };
}

/** The host removes the seat's learner for conduct, then cancels the class. */
export async function removedForConductThenClassCancelled(
  host: SeededHost,
  cls: SeededClass,
  seat: Seat,
) {
  await removeAttendeeForConduct({
    appointmentId: cls.appointmentId,
    targetUserId: seat.userId,
    actorUserId: host.userId,
    reason: "HARASSMENT",
    authorizeTx: async () => true,
    note: "Abusive messages in chat",
  });
  expect((await hostCancels(host, cls.appointmentId)).status).toBe(200);
}

/** The conduct removal's 72-hour review lapses; answers the sweep's errors. */
export async function removalLapses(): Promise<string[]> {
  const errors: string[] = [];
  await sweepConductRemovalDeadlines({
    limit: 50,
    now: new Date(Date.now() + 73 * HOUR_MS),
    errors,
  });
  return errors;
}
