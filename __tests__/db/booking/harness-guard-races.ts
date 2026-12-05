/**
 * Seeds, doors and pause points for the released-seat guard suites on the
 * database tier: an ₹8,000 class seat of eight ₹1,000 sessions, two delivered,
 * the operator's issue door and the rows the Refunds queue is read from.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { stampOwedOrHeld } from "../../../lib/payments/operations/refund-owed";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import { SEAT_SHARE_UNRECORDED_PREFIX } from "../../../lib/payments/operations/refund-purpose";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { POST as issueRefund } from "../../../app/api/admin/refunds/issue/route";

/** ₹8,000 a seat, eight ₹1,000 sessions, two delivered: ₹6,000 undelivered. */
export const CLASS = { price: 800_000, sessions: 8, delivered: 2 };
export const UNIT = CLASS.price / CLASS.sessions;
export const UNDELIVERED = UNIT * (CLASS.sessions - CLASS.delivered);

/** A class seat whose host has an earning the top-ups' holds can take. */
export async function classSeat() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, CLASS);
  const bought = await seatClassBuyer(cls, CLASS);
  await prisma.consultantEarnings.create({
    data: {
      consultantProfileId: host.consultantProfileId,
      paymentId: bought.paymentId,
      grossAmount: BigInt(CLASS.price),
      platformFeePaise: BigInt(160_000),
      consultantSharePaise: BigInt(640_000),
      cycleOrdinal: 0,
      status: "PENDING",
      holdUntil: null,
    },
  });
  return { host, cls, ...bought };
}

/** Voids a past session as an outage and stamps its ₹1,000 owed, or holds it behind the refund already owed. */
export async function voidOwed(
  occurrenceId: string,
  paymentId: string,
  daysAgo: number,
) {
  const startsAt = new Date(Date.now() - daysAgo * 86_400_000);
  const voidedAt = new Date(startsAt.getTime() + 86_400_000);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: voidedAt,
      voidedAt,
    },
  });
  await prisma.$transaction((tx) =>
    stampOwedOrHeld(tx, {
      paymentId,
      amountPaise: UNIT,
      key: occurrenceRefundKey(occurrenceId, paymentId),
      reason: "session voided by a platform outage",
    }),
  );
}

/** The operator's issue door, as the Ops panel sends it; `paysTopUp` names a held top-up row. */
export async function issue(body: {
  paymentId: string;
  amountPaise: number;
  paysTopUp?: string;
}) {
  const res = await issueRefund(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        ...body,
        idempotencyKey: randomUUID(),
        reason: "operator refund",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  const answer: unknown = await res.json();
  return { status: res.status, body: answer };
}

/** Live refunds on the payment, oldest first, with the key and record of each. */
export const refundsOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, status: { in: ["SUCCEEDED", "PENDING"] } },
      orderBy: { createdAt: "asc" },
      select: { dedupeKey: true, amountPaise: true, metadata: true },
    })
  ).map((r) => ({ ...r, amountPaise: Number(r.amountPaise) }));

/** Money returned on the payment, from its live Refund rows. */
export const refundedPaise = async (paymentId: string) =>
  (await refundsOf(paymentId)).reduce((sum, r) => sum + r.amountPaise, 0);

/** The rows a released seat left for a person, as stored. */
export const seatShareRows = (paymentId: string) =>
  prisma.systemEvent.findMany({
    where: { correlationId: `${SEAT_SHARE_UNRECORDED_PREFIX}${paymentId}` },
    select: { message: true },
  });
